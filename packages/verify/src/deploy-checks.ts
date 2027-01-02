import { appendFileSync, type Dirent, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseJunit } from "./junit";
import { run } from "./proc";

export type Manifest = {
	kind: string;
	metadata: { name: string; annotations?: Record<string, string> };
	spec?: ManifestSpec;
};

type Container = { name: string; image: string };
type PodSpec = { containers?: Container[]; initContainers?: Container[]; enableServiceLinks?: boolean };
type ManifestSpec = { imageName?: string; template?: { spec?: PodSpec } };

export type PoolValues = {
	api: { replicas: number; maxReplicas: number; processes: number; dbPoolSize: number; dbMaxOverflow: number };
	worker: { replicas: number; maxReplicas: number; dbPoolSize: number; dbMaxOverflow: number };
	temporal: { enabled: boolean };
	postgres: { maxConnections: number; overheadConnections: number };
};

const DIGEST_PINNED = /@sha256:[0-9a-f]{64}$/;
const WORKLOADS = ["Deployment", "Rollout", "StatefulSet", "DaemonSet", "Job"];

export function lookupProblems(templates: Record<string, string>): string[] {
	return Object.entries(templates)
		.filter(([, text]) => [...text.matchAll(/\{\{[\s\S]*?\}\}/g)].some(([action]) => /\blookup\b/.test(action)))
		.map(([file]) => `${file} calls lookup, which returns nothing under Argo CD`);
}

function isManifest(value: unknown): value is Manifest {
	if (typeof value !== "object" || value === null || !("kind" in value) || !("metadata" in value)) return false;
	return typeof value.kind === "string" && typeof value.metadata === "object" && value.metadata !== null && "name" in value.metadata;
}

export function parseManifests(yaml: string): Manifest[] {
	const parsed: unknown = Bun.YAML.parse(yaml);
	const documents = (Array.isArray(parsed) ? parsed : [parsed]).filter((doc) => doc !== null);
	return documents.map((doc) => {
		if (!isManifest(doc)) throw new Error(`rendered document has no kind and metadata.name: ${JSON.stringify(doc).slice(0, 200)}`);
		return doc;
	});
}

function images(manifest: Manifest): string[] {
	if (manifest.kind === "Cluster") {
		const image = manifest.spec?.imageName;
		if (!image) throw new Error(`Cluster/${manifest.metadata.name} has no spec.imageName`);
		return [image];
	}
	if (!WORKLOADS.includes(manifest.kind)) return [];
	const pod = manifest.spec?.template?.spec;
	return [...(pod?.initContainers ?? []), ...(pod?.containers ?? [])].map((container) => container.image);
}

export function imageProblems(manifests: Manifest[]): string[] {
	return manifests.flatMap((manifest) =>
		images(manifest)
			.filter((image) => !DIGEST_PINNED.test(image))
			.map((image) => `${manifest.kind}/${manifest.metadata.name} image is not digest-pinned: ${image || "(none)"}`),
	);
}

export function serviceLinkProblems(manifests: Manifest[]): string[] {
	return manifests
		.filter((manifest) => WORKLOADS.includes(manifest.kind) && manifest.spec?.template?.spec?.enableServiceLinks !== false)
		.map((manifest) => `${manifest.kind}/${manifest.metadata.name} needs enableServiceLinks: false, or Service env vars override settings`);
}

const WAVES = [
	{ kind: "Cluster", name: "postgres", wave: "-1", hook: undefined },
	{ kind: "Job", name: "prestart", wave: "0", hook: "Sync" },
	{ kind: "Rollout", name: "api", wave: "1", hook: undefined },
	{ kind: "Deployment", name: "worker", wave: "1", hook: undefined },
] as const;

export function waveProblems(manifests: Manifest[]): string[] {
	return WAVES.flatMap(({ kind, name, wave, hook }) => {
		const found = manifests.find((m) => m.kind === kind && m.metadata.name === name);
		if (!found) return [`${kind}/${name} is not rendered`];
		const actualWave = found.metadata.annotations?.["argocd.argoproj.io/sync-wave"];
		const actualHook = found.metadata.annotations?.["argocd.argoproj.io/hook"];
		if (actualWave === wave && actualHook === hook) return [];
		return [`${kind}/${name} has sync wave ${actualWave} and hook ${actualHook}, expected ${wave} and ${hook}`];
	});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeValues(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
	const merged = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const previous = merged[key];
		merged[key] = isRecord(previous) && isRecord(value) ? mergeValues(previous, value) : value;
	}
	return merged;
}

export function poolConnections({ api, worker, temporal, postgres }: PoolValues): number {
	const apiPod = api.processes * (api.dbPoolSize + api.dbMaxOverflow);
	const workerPod = worker.dbPoolSize + worker.dbMaxOverflow;
	const apiPods = Math.max(api.replicas, api.maxReplicas) + 1;
	const workerPods = Math.max(worker.replicas, worker.maxReplicas) + (temporal.enabled ? 1 : 0);
	return apiPods * apiPod + workerPods * workerPod + postgres.overheadConnections;
}

export function budgetProblems(env: string, values: PoolValues, imageWorkers: number): string[] {
	const problems: string[] = [];
	if (values.api.processes !== imageWorkers) {
		problems.push(`${env}: api.processes is ${values.api.processes} but backend/Dockerfile starts ${imageWorkers} workers`);
	}
	const total = poolConnections(values);
	if (total > values.postgres.maxConnections) {
		problems.push(`${env}: pool budget ${total} exceeds max_connections ${values.postgres.maxConnections}`);
	}
	return problems;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function listEntries(root: string, dir: string): Dirent[] {
	try {
		return readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	} catch (error) {
		if (isMissing(error)) return [];
		throw new Error(`${dir}: ${message(error)}`);
	}
}

function readYamlMapping(root: string, file: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(readFileSync(join(root, file), "utf8"));
	} catch (error) {
		throw new Error(`${file}: ${message(error)}`);
	}
	if (!isRecord(parsed)) throw new Error(`${file}: expected a YAML mapping`);
	return parsed;
}

function collect(check: () => string[]): string[] {
	try {
		return check();
	} catch (error) {
		return [message(error)];
	}
}

export function checkSingleDeployDriver(root: string): string[] {
	return collect(() => {
		const dir = "ops/deploy/drivers";
		const entries = listEntries(root, dir);
		const drivers = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name);
		const problems: string[] = entries
			.filter((entry) => !entry.isDirectory() && !entry.isSymbolicLink())
			.map((entry) => `${dir}/${entry.name}: expected a driver directory`);
		if (drivers.length > 1) {
			problems.push(`${dir}: expected at most one deploy driver, found ${drivers.length}: ${drivers.join(", ")}`);
		}
		try {
			lstatSync(join(root, "framework.yml"));
		} catch (error) {
			if (isMissing(error)) {
				if (drivers.length > 0) problems.push(`framework.yml missing; cannot match driver ${drivers.join(", ")}`);
				return problems;
			}
			throw new Error(`framework.yml: ${message(error)}`);
		}
		const config = readYamlMapping(root, "framework.yml");
		if (!isRecord(config.features)) throw new Error("framework.yml: expected a top-level features map");
		if (!Object.hasOwn(config.features, "deploy_driver")) {
			if (drivers.length > 0) {
				problems.push(`framework.yml: features.deploy_driver is missing; cannot match driver ${drivers.join(", ")}`);
			}
			return problems;
		}
		const declared = config.features.deploy_driver;
		if (typeof declared !== "string" || declared.trim() === "") {
			problems.push(`framework.yml: features.deploy_driver must be a non-empty string, got ${JSON.stringify(declared)}`);
			return problems;
		}
		for (const driver of drivers) {
			if (driver !== declared) {
				problems.push(`${dir}/${driver}: driver does not match framework.yml features.deploy_driver "${declared}"`);
			}
		}
		return problems;
	});
}

type ShellSegment = { words: string[]; raw: string; errors: Set<string> };

function shellSegments(script: string): ShellSegment[] {
	const segments: ShellSegment[] = [];
	let words: string[] = [];
	let word = "";
	let inWord = false;
	let raw = "";
	let errors = new Set<string>();
	let quote = "";

	const endWord = () => {
		if (inWord) words.push(word);
		word = "";
		inWord = false;
	};
	const endSegment = () => {
		endWord();
		if (words.length > 0 || errors.size > 0) segments.push({ words, raw: raw.trim(), errors });
		words = [];
		raw = "";
		errors = new Set<string>();
	};
	const add = (text: string) => {
		word += text;
		raw += text;
		inWord = true;
	};

	for (let i = 0; i < script.length; i++) {
		const c = script.charAt(i);
		const next = script.charAt(i + 1);
		if (quote === "'") {
			add(c);
			if (c === "'") quote = "";
			continue;
		}
		if (c === "\\") {
			if (next === "\n") {
				raw += c + next;
				i++;
			} else if (next === "") {
				add(c);
				errors.add("trailing backslash");
			} else {
				add(c + next);
				i++;
			}
			continue;
		}
		if (script.startsWith("${{", i)) {
			const close = script.indexOf("}}", i + 3);
			if (close < 0) {
				add(script.slice(i));
				errors.add("unterminated GitHub expression");
				break;
			}
			add(script.slice(i, close + 2));
			if (quote !== '"') errors.add("GitHub expressions must be double-quoted or passed through env variables");
			i = close + 1;
			continue;
		}
		if (c === "\x60" || (c === "$" && next === "(")) errors.add("command substitution is not allowed");
		if (quote === '"') {
			add(c);
			if (c === '"') quote = "";
			continue;
		}
		if (c === "'" && word.endsWith("$")) errors.add("ANSI-C quoting is not allowed");
		if (c === "'" || c === '"') {
			quote = c;
			add(c);
			continue;
		}
		if (c === "#" && !inWord) {
			const end = script.indexOf("\n", i);
			if (end < 0) break;
			i = end;
			endSegment();
			continue;
		}
		if (c === "\n" || c === "\r" || c === ";" || c === "&" || c === "|") {
			if ((c === "&" && next === "&") || (c === "|" && (next === "|" || next === "&")) || (c === "\r" && next === "\n")) i++;
			endSegment();
			continue;
		}
		if (c === " " || c === "\t") {
			raw += c;
			endWord();
			continue;
		}
		if ((c === "<" || c === ">") && next === "(") errors.add("process substitution is not allowed");
		else if (c === "<" || c === ">") errors.add("shell redirection is not allowed");
		else if (c === "(" || c === ")") errors.add("shell grouping is not allowed");
		add(c);
	}
	if (quote !== "") errors.add("unterminated quote");
	endSegment();
	return segments;
}

function defaultRun(value: unknown, where: string): Record<string, unknown> {
	if (value === undefined) return {};
	if (!isRecord(value)) throw new Error(`${where}: defaults must be a mapping`);
	if (value.run === undefined) return {};
	if (!isRecord(value.run)) throw new Error(`${where}: defaults.run must be a mapping`);
	return value.run;
}

const ALLOWED_DEPLOY_ACTIONS = ["actions/checkout", "oven-sh/setup-bun", "astral-sh/setup-uv", "aws-actions/configure-aws-credentials"];

function checkSteps(steps: unknown, where: string, defaults: Record<string, unknown>): string[] {
	if (!Array.isArray(steps)) throw new Error(`${where}: steps must be a list`);
	return steps.flatMap((step: unknown, index: number) =>
		collect(() => {
			const location = `${where}: step ${isRecord(step) && typeof step.name === "string" ? step.name : String(index)}`;
			if (!isRecord(step)) throw new Error(`${location}: expected a mapping`);
			if (["run", "uses", "parallel"].filter((key) => Object.hasOwn(step, key)).length > 1) {
				throw new Error(`${location}: expected only one of run, uses, or parallel`);
			}
			if (Object.hasOwn(step, "parallel")) return checkSteps(step.parallel, location, defaults);
			if (!Object.hasOwn(step, "run")) {
				if (typeof step.uses !== "string") throw new Error(`${location}: expected run or uses`);
				const [action, ref, ...extra] = step.uses.split("@");
				if (
					action !== undefined &&
					ALLOWED_DEPLOY_ACTIONS.includes(action) &&
					ref !== undefined &&
					ref.trim() !== "" &&
					extra.length === 0
				) {
					return [];
				}
				return [
					`${location}: action ${JSON.stringify(step.uses)} is not allowed; allowed actions are ${ALLOWED_DEPLOY_ACTIONS.join(", ")} (with @ref)`,
				];
			}
			if (typeof step.run !== "string") throw new Error(`${location}: run must be a string`);
			const problems: string[] = [];
			const shell = step.shell !== undefined ? step.shell : defaults.shell;
			if (shell !== undefined && shell !== "bash" && shell !== "sh") {
				problems.push(`${location}: unsupported shell ${JSON.stringify(shell)}; use bash or sh`);
			}
			const cwd = step["working-directory"] !== undefined ? step["working-directory"] : defaults["working-directory"];
			if (cwd !== undefined && cwd !== ".") {
				problems.push(`${location}: working-directory ${JSON.stringify(cwd)} must be the repository root`);
			}
			for (const segment of shellSegments(step.run)) {
				const prefix = `${location}: command [${segment.raw}]`;
				const command = segment.words.find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
				if (segment.errors.size > 0) {
					problems.push(`${prefix}: ${[...segment.errors].join("; ")}`);
				} else if (command !== "./deploy" && command !== "./verify") {
					problems.push(`${prefix} must invoke ./deploy or ./verify`);
				}
			}
			return problems;
		}),
	);
}

export function checkDeployWorkflows(root: string): string[] {
	return collect(() => {
		const dir = ".github/workflows";
		const files = listEntries(root, dir)
			.filter((entry) => /^deploy.*\.ya?ml$/.test(entry.name))
			.map((entry) => `${dir}/${entry.name}`);
		return files.flatMap((file) =>
			collect(() => {
				const workflow = readYamlMapping(root, file);
				if (!isRecord(workflow.jobs)) throw new Error(`${file}: expected a jobs mapping`);
				const workflowDefaults = defaultRun(workflow.defaults, file);
				return Object.entries(workflow.jobs).flatMap(([id, job]) =>
					collect(() => {
						const where = `${file}: job ${id}`;
						if (!isRecord(job)) throw new Error(`${where}: expected a mapping`);
						if (Object.hasOwn(job, "uses")) {
							if (typeof job.uses === "string" && job.uses.startsWith("./") && files.includes(job.uses.slice(2))) return [];
							return [`${where}: reusable workflow ${JSON.stringify(job.uses)} must be a local deploy workflow`];
						}
						return checkSteps(job.steps, where, { ...workflowDefaults, ...defaultRun(job.defaults, where) });
					}),
				);
			}),
		);
	});
}

function deploySources(root: string, dir = "packages/deploy/src"): string[] {
	return listEntries(root, dir).flatMap((entry) => {
		const path = `${dir}/${entry.name}`;
		if (entry.isDirectory()) return deploySources(root, path);
		if (entry.isSymbolicLink()) throw new Error(`${path}: symbolic links are not supported`);
		return entry.isFile() ? [path] : [];
	});
}

export async function runDeployPackageTests(root: string, log?: string): Promise<string[]> {
	try {
		const tests = deploySources(root).filter((file) => file.endsWith(".test.ts"));
		const note = `packages/deploy: ${tests.length} test files`;
		if (log !== undefined) appendFileSync(log, `${note}\n`);
		if (tests.length === 0) {
			console.error(note);
			return [];
		}
		const cwd = join(root, "packages/deploy");
		const temp = mkdtempSync(join(tmpdir(), "maf-deploy-tests-"));
		try {
			const junit = join(temp, "junit.xml");
			const filters = tests.map((file) => `./${relative(cwd, join(root, file))}`);
			const result = await run([process.execPath, "test", ...filters, "--reporter=junit", `--reporter-outfile=${junit}`], {
				cwd,
				...(log !== undefined ? { log } : {}),
			});
			if (result.code !== 0) return [`packages/deploy: bun test exited ${result.code}:\n${result.out.trim()}`];
			const report = Bun.file(junit);
			if (!(await report.exists())) return [`packages/deploy: bun test produced no JUnit report:\n${result.out.trim()}`];
			const counts = parseJunit(await report.text());
			const problems = counts.failures.map((failure) => `packages/deploy: ${failure}`);
			if (counts.passed === 0) problems.push(`packages/deploy: ${tests.length} test files ran no passing tests`);
			return problems;
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	} catch (error) {
		return [`packages/deploy: ${message(error)}`];
	}
}

export async function checkDeployPackageTypes(root: string, log: string): Promise<string[]> {
	try {
		const sources = [
			...deploySources(root),
			...deploySources(root, "ops/deploy/drivers"),
			...deploySources(root, "ops/deploy/driver-templates"),
		];
		if (!sources.some((file) => file.endsWith(".ts") || file.endsWith(".tsx"))) return [];
		const cwd = join(root, "packages/deploy");
		const tsc = Bun.resolveSync("typescript/bin/tsc", import.meta.dir);
		const result = await run([process.execPath, tsc, "--noEmit", "-p", join(cwd, "tsconfig.json")], { cwd, log });
		return result.code === 0 ? [] : [`packages/deploy: typecheck exited ${result.code}:\n${result.out.trim()}`];
	} catch (error) {
		return [`packages/deploy: ${message(error)}`];
	}
}
