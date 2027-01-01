import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	type DeployDriver,
	DeployFailureError,
	DeploySetupError,
	type DeployStatus,
	isRecord,
	parseDigest,
	parseEnv,
} from "../../../../packages/deploy/src/contract";

type Env = "preprod" | "prod";
type RunOptions = { input?: string; env?: Record<string, string> };
type Runner = (command: readonly string[], options?: RunOptions) => Promise<{ code: number; stdout: string; stderr: string }>;

type DriverOptions = {
	run?: Runner;
	fetch?: (url: string, init?: RequestInit) => Promise<Response>;
	metaUrl?: string;
	kubeContext?: string;
	timeoutMs?: number;
	pollIntervalMs?: number;
};

type State = { env: Env; remote: boolean; main: string; target: string | null; digest: string | null };

const UNRELEASED = `sha256:${"0".repeat(64)}`;
const PREPROD = "env/preprod";
const valuesPath = (env: Env) => `ops/deploy/values/${env}.yaml`;
const lines = (text: string) => text.split("\n").filter((line) => line !== "");
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function parsed(text: string, source: string, yaml = false): unknown {
	try {
		return yaml ? Bun.YAML.parse(text) : JSON.parse(text);
	} catch (error) {
		throw new DeployFailureError(`${source}: invalid ${yaml ? "YAML" : "JSON"}: ${message(error)}`);
	}
}

function record(value: unknown, source: string): Record<string, unknown> {
	if (!isRecord(value)) throw new DeployFailureError(`${source}: expected an object`);
	return value;
}

function storedDigest(text: string, source: string): string | null {
	const value = parsed(text, source, true);
	if (!isRecord(value) || !isRecord(value.image) || value.image.digest === undefined) {
		throw new DeploySetupError(`${source}: missing image.digest`);
	}
	try {
		const digest = parseDigest(value.image.digest);
		return digest === UNRELEASED ? null : digest;
	} catch (error) {
		throw new DeploySetupError(`${source}: image.digest: ${message(error)}`);
	}
}

function setDigest(text: string, digest: string, source: string): string {
	storedDigest(text, source);
	let inImage = false;
	let count = 0;
	const result = text
		.split("\n")
		.map((line) => {
			if (/^[^\s#]/.test(line)) inImage = /^image:\s*(#.*)?$/.test(line);
			if (!inImage || !/^ {2}digest:/.test(line)) return line;
			count++;
			return `  digest: ${digest}`;
		})
		.join("\n");
	if (count !== 1 || storedDigest(result, source) !== digest) {
		throw new DeploySetupError(`${source}: expected one image.digest entry that can be updated`);
	}
	return result;
}

const ENVS = "infra/terraform/envs";
const NO_CLOUD_CREDENTIALS =
	/No valid credential sources found|failed to refresh cached credentials|InvalidClientTokenId|ExpiredToken|Missing Region/;
const revisionPath = (env: Env) => `${ENVS}/${env}/revision`;

function parseRevision(text: string, source: string): string {
	const value = text.endsWith("\n") ? text.slice(0, -1) : text;
	if (!/^[0-9a-f]{40}$/.test(value)) {
		throw new DeploySetupError(`${source}: expected a 40-character lowercase hex commit SHA, got ${JSON.stringify(text)}`);
	}
	return value;
}

async function temporary<T>(action: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "maf-actions-argo-"));
	try {
		return await action(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function environment(value: string): Env {
	const env = parseEnv(value);
	if (env !== "preprod" && env !== "prod") {
		throw new DeploySetupError(`invalid env ${JSON.stringify(env)}: expected preprod or prod`);
	}
	return env;
}

function liveUrl(value: string, source: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new DeploySetupError(`${source}: invalid URL ${JSON.stringify(value)}`);
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || url.search || url.hash || url.username || url.password) {
		throw new DeploySetupError(`${source}: expected an http or https base URL without credentials, query, or fragment`);
	}
	return url.href.replace(/\/+$/, "");
}

export async function runCommand(repoRoot: string, command: readonly string[], opts: RunOptions = {}) {
	try {
		const proc = Bun.spawn([...command], {
			cwd: repoRoot,
			env: { ...process.env, ...opts.env },
			stdin: opts.input === undefined ? "ignore" : new TextEncoder().encode(opts.input),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, stdout, stderr };
	} catch (error) {
		throw new DeploySetupError(`cannot run ${String(command[0])}: ${message(error)}`);
	}
}

export function createDriver(repoRoot: string, options: DriverOptions = {}): DeployDriver {
	const run: Runner = options.run ?? ((command, opts) => runCommand(repoRoot, command, opts));
	const fetchLive = options.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
	const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;
	const pollIntervalMs = options.pollIntervalMs ?? 5000;
	async function check(command: string[], opts?: RunOptions): Promise<string> {
		const result = await run(command, opts);
		if (result.code !== 0) {
			const detail = (result.stderr.trim() !== "" ? result.stderr : result.stdout).trim();
			throw new DeployFailureError(
				`${command.slice(0, 4).join(" ")} failed with exit code ${result.code}${detail === "" ? "" : `: ${detail}`}`,
			);
		}
		return result.stdout;
	}

	const git = (args: string[], opts?: RunOptions) => check(["git", ...args], opts);
	const oid = async (args: string[], opts?: RunOptions) => (await git(args, opts)).trim();

	function liveConfig(env: Env) {
		const prefix = `DEPLOY_${env.toUpperCase()}`;
		// external: GitHub Actions sets an environment variable to an empty string when its repository variable is unset.
		const envMeta = process.env[`${prefix}_META_URL`];
		const envContext = process.env[`${prefix}_KUBE_CONTEXT`];
		const meta = options.metaUrl ?? (envMeta === "" ? undefined : envMeta);
		const context = options.kubeContext ?? (envContext === "" ? undefined : envContext);
		if (context !== undefined && context.trim() === "") throw new DeploySetupError(`${prefix}_KUBE_CONTEXT is empty`);
		return {
			url: meta === undefined ? undefined : liveUrl(meta, options.metaUrl === undefined ? `${prefix}_META_URL` : "metaUrl"),
			context,
		};
	}

	async function refs(): Promise<Map<string, string>> {
		const result = new Map<string, string>();
		for (const line of lines(await git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes/origin"]))) {
			const [name, sha] = line.split(" ");
			if (name === undefined || sha === undefined) throw new DeployFailureError(`cannot parse git ref: ${line}`);
			result.set(name, sha);
		}
		return result;
	}

	async function digestAt(commit: string, env: Env): Promise<string | null> {
		const path = valuesPath(env);
		return storedDigest(await git(["show", `${commit}:${path}`]), `${commit.slice(0, 12)}:${path}`);
	}

	async function state(value: string): Promise<State> {
		const env = environment(value);
		const remotes = lines(await git(["remote"]));
		const remote = remotes.includes("origin");
		if (!remote && remotes.length > 0) throw new DeploySetupError(`git remote origin is missing; found ${remotes.join(", ")}`);
		if (remote) {
			const specs = ["main", "env/*", "deploy/*"].map((name) => `+refs/heads/${name}:refs/remotes/origin/${name}`);
			await git(["fetch", "--prune", "--no-tags", "--no-write-fetch-head", "origin", ...specs]);
		}
		const known = await refs();
		const prefix = remote ? "refs/remotes/origin/" : "refs/heads/";
		const main = known.get(`${prefix}main`);
		if (main === undefined) throw new DeploySetupError(`main branch not found in ${remote ? "origin" : repoRoot}`);
		const target = env === "prod" ? main : (known.get(prefix + PREPROD) ?? null);
		const digest = await digestAt(target ?? main, env);
		return { env, remote, main, target, digest: target === null ? null : digest };
	}

	async function changedTree(commit: string, env: Env, digest: string, rebuild: boolean): Promise<string> {
		const path = valuesPath(env);
		const updated = setDigest(await git(["show", `${commit}:${path}`]), digest, `${commit.slice(0, 12)}:${path}`);
		const blob = await oid(["hash-object", "-w", "--stdin"], { input: updated });
		return temporary(async (dir) => {
			const opts = { env: { GIT_INDEX_FILE: join(dir, "index") } };
			if (rebuild) {
				await git(["read-tree", "--empty"], opts);
				await git(["read-tree", "--prefix=ops/deploy", `${commit}:ops/deploy`], opts);
			} else {
				await git(["read-tree", commit], opts);
			}
			await git(["update-index", "--cacheinfo", `100644,${blob},${path}`], opts);
			return oid(["write-tree"], opts);
		});
	}

	async function commitTree(tree: string, parent: string, subject: string, body?: string): Promise<string> {
		for (const role of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
			if ((await run(["git", "var", role])).code !== 0) {
				throw new DeploySetupError(
					`missing git identity (${role}); set user.name and user.email, or GIT_AUTHOR_NAME/GIT_AUTHOR_EMAIL and GIT_COMMITTER_NAME/GIT_COMMITTER_EMAIL`,
				);
			}
		}
		const args = ["commit-tree", tree, "-p", parent, "-m", subject];
		if (body !== undefined) args.push("-m", body);
		return oid(args);
	}

	async function markedRollback(commit: string, env: Env, digest: string): Promise<boolean> {
		const message = await git(["show", "-s", "--format=%B", commit]);
		if (!message.split("\n").some((line) => line.trim() === `Deploy-Rollback: ${env}`)) return false;
		return (await digestAt(commit, env)) === digest;
	}

	async function landedAsRollback(commit: string, env: Env, digest: string): Promise<boolean> {
		if (await markedRollback(commit, env, digest)) return true;
		const ids = (await git(["rev-list", "--parents", "-n", "1", commit])).trim().split(" ");
		const firstParent = ids[1];
		if (ids.length < 3 || firstParent === undefined) return false;
		for (const introduced of lines(await git(["rev-list", `${firstParent}..${commit}`]))) {
			if (introduced !== commit && (await markedRollback(introduced, env, digest))) return true;
		}
		return false;
	}

	async function publishPreprod(s: State, commit: string): Promise<void> {
		const branch = `refs/heads/${PREPROD}`;
		if (lines(await git(["worktree", "list", "--porcelain"])).includes(`branch ${branch}`)) {
			throw new DeploySetupError(`${PREPROD} is checked out in a worktree; switch that worktree to another branch before deploying`);
		}
		if (s.remote) {
			await git(["push", "origin", `${commit}:${branch}`]);
			await git(["update-ref", branch, commit]);
		} else {
			await git(["update-ref", branch, commit, s.target !== null ? s.target : "0".repeat(s.main.length)]);
		}
	}

	async function proposeProd(s: State, digest: string, action: "promote" | "rollback"): Promise<{ summary: string }> {
		if (!s.remote) throw new DeploySetupError("prod requires git remote origin to open a pull request");
		const baseName = `deploy/prod-${action === "rollback" ? "rollback-" : ""}${digest.slice(7, 19)}`;
		const title = `deploy: ${action} prod ${digest}`;
		const tree = await changedTree(s.main, "prod", digest, false);
		const candidates = [baseName, `${baseName}-${s.main.slice(0, 8)}`];
		const matches = async (commit: string) =>
			(await oid(["rev-parse", `${commit}^{tree}`])) === tree && (await oid(["rev-parse", `${commit}^`])) === s.main;

		for (const branch of candidates) {
			const existing = (await refs()).get(`refs/remotes/origin/${branch}`);
			if (existing !== undefined && !(await matches(existing))) continue;
			const prs = parsed(
				await check(["gh", "pr", "list", "--base", "main", "--head", branch, "--state", "open", "--json", "url"]),
				"gh pr list",
			);
			if (!Array.isArray(prs) || prs.length > 1)
				throw new DeployFailureError(`gh pr list: expected at most one open pull request for ${branch}`);
			let url: string;
			if (prs.length === 1) {
				const found = record(prs[0], "gh pr list").url;
				if (typeof found !== "string" || found === "") throw new DeployFailureError(`gh pr list: pull request for ${branch} has no url`);
				if (existing === undefined) throw new DeployFailureError(`open pull request ${found} has no remote branch ${branch}`);
				url = found;
			} else {
				if (existing === undefined) {
					const local = (await refs()).get(`refs/heads/${branch}`);
					if (local !== undefined && !(await matches(local))) continue;
					const commit = local ?? (await commitTree(tree, s.main, title, action === "rollback" ? "Deploy-Rollback: prod" : undefined));
					await git(["push", "origin", `${commit}:refs/heads/${branch}`]);
				}
				const sections = [
					"## Why",
					title,
					"## Summary",
					`Updates ${valuesPath("prod")} image.digest to ${digest}.`,
					"## Verification",
					"./deploy verified the pinned image digest format. The cluster verifies that the image exists when it pulls it.",
				];
				const body = sections.join("\n\n");
				url = (await check(["gh", "pr", "create", "--base", "main", "--head", branch, "--title", title, "--body", body])).trim();
				if (url === "") throw new DeployFailureError(`gh pr create returned no pull request URL for ${branch}`);
			}
			return { summary: `prod: awaiting review of ${digest} on ${branch}: ${url}` };
		}
		throw new DeployFailureError(`prod: existing branches for ${digest} contain different changes: ${candidates.join(", ")}`);
	}

	async function observe(s: State): Promise<{ status: DeployStatus; detail: string }> {
		const { env, digest } = s;
		const live = liveConfig(env);
		if (digest === null) return { status: { env, digest: null, rollout: "none", healthy: false }, detail: "no image deployed" };
		if (live.url === undefined && live.context === undefined) {
			return { status: { env, digest, rollout: "none", healthy: false }, detail: "live checks are not configured" };
		}
		const pending = (detail: string, rollout: "progressing" | "failed" = "progressing") => ({
			status: { env, digest, rollout, healthy: false } satisfies DeployStatus,
			detail,
		});
		if (live.context !== undefined) {
			const context = live.context;
			const kubectl = async (namespace: string, resource: string, name: string) =>
				record(
					parsed(
						await check(["kubectl", "--context", context, "-n", namespace, "get", resource, name, "-o", "json"]),
						`${resource}/${name}`,
					),
					`${resource}/${name}`,
				);
			const appName = `maf-${env}`;
			const app = await kubectl("argocd", "applications.argoproj.io", appName);
			const status = app.status === undefined ? {} : record(app.status, `${appName}.status`);
			const sync = status.sync === undefined ? {} : record(status.sync, `${appName}.status.sync`);
			const health = status.health === undefined ? {} : record(status.health, `${appName}.status.health`);
			if (sync.status !== "Synced" || health.status !== "Healthy" || sync.revision !== s.target) {
				return pending(
					`${appName}: sync ${String(sync.status)}, health ${String(health.status)}, revision ${String(sync.revision)}`,
					sync.revision === s.target && health.status === "Degraded" ? "failed" : "progressing",
				);
			}
			const rollout = await kubectl("app", "rollouts.argoproj.io", "api");
			const spec = record(rollout.spec, "rollout api.spec");
			const pod = record(record(spec.template, "rollout api.spec.template").spec, "rollout api.spec.template.spec");
			if (!Array.isArray(pod.containers)) throw new DeployFailureError("rollout api: missing spec.template.spec.containers");
			const image = record(
				pod.containers.find((container: unknown) => isRecord(container) && container.name === "api"),
				"rollout api container",
			).image;
			if (typeof image !== "string" || image === "") throw new DeployFailureError("rollout api: container api has no image");
			if (!image.endsWith(`@${digest}`)) return pending(`rollout api runs ${image}, expected ${digest}`);
			const rolloutStatus = rollout.status === undefined ? {} : record(rollout.status, "rollout api.status");
			if (rolloutStatus.phase !== "Healthy") {
				return pending(`rollout api phase ${String(rolloutStatus.phase)}`, rolloutStatus.phase === "Degraded" ? "failed" : "progressing");
			}
		}
		if (live.url !== undefined) {
			const get = async (path: string): Promise<Response | string> => {
				try {
					return await fetchLive(live.url + path, { signal: AbortSignal.timeout(10_000) });
				} catch (error) {
					return `GET ${live.url}${path} failed: ${message(error)}`;
				}
			};
			const endpoint = `${live.url}/api/v1/meta`;
			const response = await get("/api/v1/meta");
			if (typeof response === "string") return pending(response);
			if (!response.ok) return pending(`GET ${endpoint} returned HTTP ${response.status}`);
			const body = record(parsed(await response.text(), endpoint), endpoint);
			if (typeof body.image_digest !== "string") throw new DeployFailureError(`${endpoint} returned no image_digest`);
			let actual: string;
			try {
				actual = parseDigest(body.image_digest);
			} catch (error) {
				throw new DeployFailureError(`${endpoint}: invalid image_digest: ${message(error)}`);
			}
			if (actual !== digest) return pending(`${endpoint} serves ${actual}, expected ${digest}`);
			const ready = await get("/readyz");
			if (typeof ready === "string") return pending(ready);
			if (!ready.ok) return pending(`GET ${live.url}/readyz returned HTTP ${ready.status}`);
		}
		return { status: { env, digest, rollout: "complete", healthy: true }, detail: "healthy" };
	}

	async function waitForLive(s: State): Promise<void> {
		const live = liveConfig(s.env);
		if (live.url === undefined && live.context === undefined) return;
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const observed = await observe(s);
			if (observed.status.healthy) return;
			if (observed.status.rollout === "failed") throw new DeployFailureError(`${s.env}: deployment failed: ${observed.detail}`);
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new DeployFailureError(`${s.env}: timed out waiting for ${String(s.digest)}: ${observed.detail}`);
			await Bun.sleep(Math.min(pollIntervalMs, remaining));
		}
	}

	async function render(dir: string, env: Env, deployed: string | null = null): Promise<{ text: string; count: number }> {
		const values = join(dir, valuesPath(env));
		if (!existsSync(values)) throw new DeploySetupError(`missing ${values}`);
		const localDigest = storedDigest(readFileSync(values, "utf8"), values);
		const chart = join(dir, "ops/deploy/chart");
		const command = "helm template maf".split(" ");
		command.push(chart, "--namespace", "app", "-f", join(chart, "values.yaml"), "-f", values);
		if (localDigest === null && deployed !== null) command.push("--set-string", `image.digest=${deployed}`);
		const flags = join(dir, "ops/deploy/flags/flags.json");
		if (existsSync(flags)) command.push("--set-file", `flagd.flags=${flags}`);
		const rendered = await check(command);
		let count = 0;
		const text = rendered
			.split(/^---\s*$/m)
			.filter((doc) => doc.trim() !== "")
			.map((doc) => {
				const value = parsed(doc, `${env} rendered chart`, true);
				const manifest = record(value, `${env} rendered chart`);
				count++;
				if (manifest.kind !== "Secret") return `---\n${doc.replace(/^\n/, "")}`;
				const metadata = record(manifest.metadata, `${env} Secret.metadata`);
				if (typeof metadata.name !== "string") throw new DeployFailureError(`${env}: Secret has no metadata.name`);
				return `---\nkind: Secret\nmetadata:\n  name: ${metadata.name}\nredacted: ${createHash("sha256").update(doc).digest("hex")}\n`;
			})
			.join("");
		if (count === 0) throw new DeployFailureError(`${env}: helm template rendered no resources`);
		return { text, count };
	}

	function infraDir(env: Env): string | undefined {
		const path = join(repoRoot, "infra/terraform/envs", env);
		if (!existsSync(path)) return undefined;
		if (!statSync(path).isDirectory()) throw new DeploySetupError(`${path} is not a directory`);
		return path;
	}

	function destructiveChanges(plan: unknown): string[] {
		const value = record(plan, "tofu show");
		if (typeof value.format_version !== "string") throw new DeployFailureError("tofu show: missing format_version");
		const changes = value.resource_changes;
		if (changes === undefined) return [];
		if (!Array.isArray(changes)) throw new DeployFailureError("tofu show: resource_changes is not an array");
		const problems: string[] = [];
		for (const item of changes) {
			const change = record(item, "tofu show resource change");
			const details = record(change.change, "tofu show resource change.change");
			if (typeof change.address !== "string" || !Array.isArray(details.actions)) {
				throw new DeployFailureError("tofu show: resource change is missing address or change.actions");
			}
			if (details.actions.includes("delete")) problems.push(change.address);
		}
		return problems;
	}

	async function revisionOnMain(s: State, env: Env): Promise<string | undefined> {
		const path = revisionPath(env);
		if ((await git(["ls-tree", "--name-only", s.main, "--", path])).trim() === "") return undefined;
		return parseRevision(await git(["show", `${s.main}:${path}`]), `${s.main.slice(0, 12)}:${path}`);
	}

	async function revisionTree(commit: string, revision: string): Promise<string> {
		const path = revisionPath("prod");
		const blob = await oid(["hash-object", "-w", "--stdin"], { input: `${revision}\n` });
		return temporary(async (dir) => {
			const opts = { env: { GIT_INDEX_FILE: join(dir, "index") } };
			await git(["read-tree", commit], opts);
			await git(["update-index", "--cacheinfo", `100644,${blob},${path}`], opts);
			return oid(["write-tree"], opts);
		});
	}

	async function proposeProdInfra(s: State, current: string, revision: string): Promise<{ summary: string }> {
		if (!s.remote) throw new DeploySetupError("prod requires git remote origin to open a pull request");
		const baseName = `deploy/prod-infra-${revision.slice(0, 12)}`;
		const title = `deploy: promote prod infrastructure to ${revision.slice(0, 12)}`;
		const tree = await revisionTree(s.main, revision);
		const candidates = [baseName, `${baseName}-${s.main.slice(0, 8)}`];
		const matches = async (commit: string) =>
			(await oid(["rev-parse", `${commit}^{tree}`])) === tree && (await oid(["rev-parse", `${commit}^`])) === s.main;
		for (const branch of candidates) {
			const existing = (await refs()).get(`refs/remotes/origin/${branch}`);
			if (existing !== undefined && !(await matches(existing))) continue;
			const prs = parsed(
				await check(["gh", "pr", "list", "--base", "main", "--head", branch, "--state", "open", "--json", "url"]),
				"gh pr list",
			);
			if (!Array.isArray(prs) || prs.length > 1)
				throw new DeployFailureError(`gh pr list: expected at most one open pull request for ${branch}`);
			let url: string;
			if (prs.length === 1) {
				const found = record(prs[0], "gh pr list").url;
				if (typeof found !== "string" || found === "") throw new DeployFailureError(`gh pr list: pull request for ${branch} has no url`);
				if (existing === undefined) throw new DeployFailureError(`open pull request ${found} has no remote branch ${branch}`);
				url = found;
			} else {
				if (existing === undefined) {
					const local = (await refs()).get(`refs/heads/${branch}`);
					if (local !== undefined && !(await matches(local))) continue;
					const commit = local ?? (await commitTree(tree, s.main, title));
					await git(["push", "origin", `${commit}:refs/heads/${branch}`]);
				}
				const body = [
					"## Why",
					`prod pins infrastructure revision ${current}, but preprod pins ${revision}. Infrastructure must land in prod before the app promotion.`,
					"## Summary",
					`Updates only ${revisionPath("prod")} to ${revision}.`,
					"## Verification",
					"./deploy infra prod applies the pinned revision after this pull request merges.",
				].join("\n\n");
				url = (await check(["gh", "pr", "create", "--base", "main", "--head", branch, "--title", title, "--body", body])).trim();
				if (url === "") throw new DeployFailureError(`gh pr create returned no pull request URL for ${branch}`);
			}
			return {
				summary: `prod: infrastructure revision ${current} lags preprod revision ${revision}; merge the infra-only pull request before the app promotion: ${url}`,
			};
		}
		throw new DeployFailureError(`prod: existing branches for infrastructure revision ${revision} contain different changes: ${candidates.join(", ")}`);
	}

	async function pinnedInfra<T>(env: Env, scratch: string, action: (dir: string) => Promise<T>): Promise<T> {
		const source = infraDir(env);
		if (source === undefined) throw new DeploySetupError(`missing infrastructure directory ${join(repoRoot, ENVS, env)}`);
		const file = join(source, "revision");
		if (!existsSync(file)) throw new DeploySetupError(`missing ${revisionPath(env)}`);
		const revision = parseRevision(readFileSync(file, "utf8"), revisionPath(env));
		let kind = await run(["git", "cat-file", "-t", revision]);
		if (kind.code !== 0 && (await git(["rev-parse", "--is-shallow-repository"])).trim() === "true") {
			const remotes = lines(await git(["remote"]));
			if (remotes.includes("origin")) {
				await git(["fetch", "--unshallow", "--no-tags", "--no-write-fetch-head", "origin"]);
				kind = await run(["git", "cat-file", "-t", revision]);
			}
		}
		if (kind.code !== 0 || kind.stdout.trim() !== "commit") {
			throw new DeploySetupError(`${revisionPath(env)}: revision ${revision} is not a commit in this repository`);
		}
		const root = join(scratch, "pinned");
		const archive = join(scratch, "pinned.tar");
		mkdirSync(root);
		await git(["archive", "--format=tar", `--output=${archive}`, revision, "infra/terraform/modules", "infra/terraform/contract"]);
		await check(["tar", "-xf", archive, "-C", root]);
		const target = join(root, ENVS, env);
		cpSync(source, target, { recursive: true, filter: (f) => basename(f) !== ".terraform" && !basename(f).includes(".tfstate") });
		return action(target);
	}

	return {
		async plan(value) {
			const env = environment(value);
			const s = await state(env);
			const desired = await render(repoRoot, env, env === "preprod" ? s.digest : null);
			return temporary(async (dir) => {
				let result = `${env}: rendered ${desired.count} resources`;
				if (s.target === null) {
					result += `; no deployed target ${PREPROD}`;
				} else {
					const targetDir = join(dir, "target");
					const archive = join(dir, "target.tar");
					await git(["archive", "--format=tar", `--output=${archive}`, s.target, "ops/deploy"]);
					mkdirSync(targetDir);
					await check(["tar", "-xf", archive, "-C", targetDir]);
					const current = await render(targetDir, env);
					writeFileSync(join(dir, "current.yaml"), current.text);
					writeFileSync(join(dir, "desired.yaml"), desired.text);
					result += `; compared with ${env === "preprod" ? PREPROD : "main"} at ${s.target.slice(0, 12)}`;
					const diffArgs = "git diff --no-index --no-ext-diff --no-color --".split(" ");
					const diff = await run([...diffArgs, join(dir, "current.yaml"), join(dir, "desired.yaml")]);
					if (diff.code === 0) result += "; no chart changes";
					else if (diff.code === 1 && diff.stdout !== "") result += `\n${diff.stdout.trimEnd()}`;
					else throw new DeployFailureError(`git diff failed with exit code ${diff.code}: ${diff.stderr.trim()}`);
				}
				if (infraDir(env) !== undefined) {
					const opts = { env: { TF_DATA_DIR: join(dir, "tofu") } };
					await pinnedInfra(env, dir, async (infra) => {
						const tofu = (args: string[]) => run(["tofu", `-chdir=${infra}`, ...args], opts);
						const init = await tofu(["init", "-input=false", "-lockfile=readonly"]);
						const planned = init.code === 0 ? await tofu(["plan", "-input=false", "-lock=false", "-no-color"]) : init;
						if (planned.code === 0) {
							result += `\n${planned.stdout.trimEnd()}`;
							return;
						}
						const detail = (planned.stderr.trim() !== "" ? planned.stderr : planned.stdout).trim();
						if (!NO_CLOUD_CREDENTIALS.test(detail)) {
							const action = init.code === 0 ? "plan" : "init";
							throw new DeployFailureError(
								`tofu ${action} failed with exit code ${planned.code}${detail === "" ? "" : `: ${detail}`}`,
							);
						}
						result += "; terraform plan skipped because no cloud credentials are available";
					});
				}
				return { summary: result };
			});
		},

		async infra(value) {
			const env = environment(value);
			return temporary(async (dir) => pinnedInfra(env, dir, async (path) => {
				const plan = join(dir, "infra.tfplan");
				const tofu = (...args: string[]) => check(["tofu", `-chdir=${path}`, ...args]);
				await tofu("init", "-input=false", "-lockfile=readonly");
				await tofu("plan", "-input=false", "-no-color", `-out=${plan}`);
				const destroys = destructiveChanges(parsed(await tofu("show", "-json", plan), "tofu show"));
				if (destroys.length > 0)
					throw new DeployFailureError(`${env}: refusing to delete or replace infrastructure: ${destroys.join(", ")}`);
				await tofu("apply", "-input=false", "-no-color", plan);
				const revision = parseRevision(readFileSync(join(path, "revision"), "utf8"), revisionPath(env));
				return { summary: `${env}: infrastructure applied from infra/terraform/envs/${env} at revision ${revision}` };
			}));
		},

		async promote(value, input) {
			const env = environment(value);
			const digest = parseDigest(input);
			if (digest === UNRELEASED) throw new DeploySetupError(`invalid digest ${digest}: this value marks an unreleased environment`);
			liveConfig(env);
			const s = await state(env);
			if (env === "prod") {
				const preprodRevision = await revisionOnMain(s, "preprod");
				const prodRevision = await revisionOnMain(s, "prod");
				if ((preprodRevision === undefined) !== (prodRevision === undefined)) {
					const missing = preprodRevision === undefined ? "preprod" : "prod";
					throw new DeploySetupError(`missing ${revisionPath(missing)} on main; preprod and prod must both pin a revision`);
				}
				if (preprodRevision !== undefined && prodRevision !== undefined && preprodRevision !== prodRevision) {
					return proposeProdInfra(s, prodRevision, preprodRevision);
				}
				if (s.digest !== digest) return proposeProd(s, digest, "promote");
				await waitForLive(s);
				return { summary: `prod: already at ${digest}` };
			}
			const tree = await changedTree(s.main, env, digest, true);
			let next = s;
			if (s.target === null || (await oid(["rev-parse", `${s.target}^{tree}`])) !== tree) {
				const commit = await commitTree(tree, s.target ?? s.main, `deploy: promote preprod ${digest}`);
				await publishPreprod(s, commit);
				next = { ...s, target: commit, digest };
			}
			await waitForLive(next);
			return { summary: `preprod: ${next === s ? "already at " : "promoted "}${digest} on ${PREPROD}` };
		},

		async rollback(value) {
			const env = environment(value);
			liveConfig(env);
			const s = await state(env);
			const missing = () => new DeployFailureError(`${env}: no previous release to roll back to`);
			if (s.target === null || s.digest === null) throw missing();
			for (let cursor = s.target; ; ) {
				const info = await git(["rev-list", "--parents", "-n", "1", cursor]);
				const parent = info.trim().split(" ")[1];
				if (parent === undefined) throw missing();
				const exists = (await git(["ls-tree", "--name-only", parent, "--", valuesPath(env)])).trim() !== "";
				const previous = exists ? await digestAt(parent, env) : null;
				if (previous === s.digest) {
					cursor = parent;
					continue;
				}
				if (previous === null) throw missing();
				if (await landedAsRollback(cursor, env, s.digest)) {
					await waitForLive(s);
					return { summary: `${env}: already rolled back to ${s.digest}` };
				}
				if (env === "prod") return proposeProd(s, previous, "rollback");
				const tree = await changedTree(s.target, env, previous, false);
				const commit = await commitTree(tree, s.target, `deploy: rollback ${env} ${previous}`, `Deploy-Rollback: ${env}`);
				await publishPreprod(s, commit);
				await waitForLive({ ...s, target: commit, digest: previous });
				return { summary: `${env}: rolled back to ${previous}` };
			}
		},

		async status(value) {
			return (await observe(await state(environment(value)))).status;
		},
	};
}
