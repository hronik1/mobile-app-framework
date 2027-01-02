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
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export type DriverOptions = {
	run?: Runner;
	fetch?: Fetcher;
	metaUrl?: string;
	timeoutMs?: number;
	pollIntervalMs?: number;
};
type Config = {
	url: string;
	apiKey: string;
	space: string;
	project: string;
	cap: number;
};
type TaskState = "Queued" | "Executing" | "Cancelling" | "Success" | "Failed" | "Canceled" | "TimedOut";
const TASK_STATES: readonly TaskState[] = ["Queued", "Executing", "Cancelling", "Success", "Failed", "Canceled", "TimedOut"];
type Task = { id: string; state: TaskState; pending: boolean };
type Release = { id: string; version: string; digest: string };
type Deployment = {
	id: string;
	releaseId: string;
	taskId: string;
	created: string;
	rollback: boolean;
};
type Attempt = { deployment: Deployment; release: Release; task: Task };
const UNRELEASED = `sha256:${"0".repeat(64)}`;
const ENVS = "infra/terraform/envs";
const NO_CLOUD_CREDENTIALS =
	/No valid credential sources found|failed to refresh cached credentials|InvalidClientTokenId|ExpiredToken|Missing Region/;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const rollbackMarker = (env: Env) => `Deploy-Rollback: ${env}`;
const versionOf = (digest: string) => digest.slice("sha256:".length);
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
function str(value: Record<string, unknown>, key: string, source: string): string {
	const found = value[key];
	if (typeof found !== "string" || found === "") throw new DeployFailureError(`${source}: missing ${key}`);
	return found;
}
function environment(value: string): Env {
	const env = parseEnv(value);
	if (env !== "preprod" && env !== "prod") {
		throw new DeploySetupError(`invalid env ${JSON.stringify(env)}: expected preprod or prod`);
	}
	return env;
}
function baseUrl(value: string, source: string): string {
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
function requiredEnv(name: string): string {
	const value = process.env[name];
	if (value === undefined || value.trim() === "") throw new DeploySetupError(`${name} is missing or empty`);
	return value.trim();
}
function octopusConfig(): Config {
	const url = baseUrl(requiredEnv("OCTOPUS_URL"), "OCTOPUS_URL");
	const apiKey = requiredEnv("OCTOPUS_API_KEY");
	const space = requiredEnv("OCTOPUS_SPACE_ID");
	const project = requiredEnv("OCTOPUS_PROJECT_ID");
	for (const [name, id] of [
		["OCTOPUS_SPACE_ID", space],
		["OCTOPUS_PROJECT_ID", project],
	] as const) {
		if (!/^[A-Za-z0-9-]+$/.test(id)) throw new DeploySetupError(`${name}: invalid id ${JSON.stringify(id)}`);
	}
	const rawCap = process.env.OCTOPUS_CONCURRENCY_CAP;
	let cap = 5;
	if (rawCap !== undefined && rawCap !== "") {
		if (!/^[1-9][0-9]*$/.test(rawCap.trim())) {
			throw new DeploySetupError(`OCTOPUS_CONCURRENCY_CAP: expected a positive integer, got ${JSON.stringify(rawCap)}`);
		}
		cap = Number.parseInt(rawCap.trim(), 10);
	}
	return { url, apiKey, space, project, cap };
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
function parseRevision(text: string, source: string): string {
	const value = text.endsWith("\n") ? text.slice(0, -1) : text;
	if (!/^[0-9a-f]{40}$/.test(value)) {
		throw new DeploySetupError(`${source}: expected a 40-character lowercase hex commit SHA, got ${JSON.stringify(text)}`);
	}
	return value;
}
async function temporary<T>(action: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "maf-octopus-"));
	try {
		return await action(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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
	const http: Fetcher = options.fetch ?? ((url, init) => fetch(url, init));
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
	const git = (args: string[]) => check(["git", ...args]);
	async function api(config: Config, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
		const url = `${config.url}/api/${config.space}${path}`;
		let response: Response;
		try {
			response = await http(url, {
				method,
				headers: {
					"X-Octopus-ApiKey": config.apiKey,
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (error) {
			throw new DeployFailureError(`${method} ${url} failed: ${message(error)}`);
		}
		const text = await response.text();
		if (response.status === 401 || response.status === 403) {
			throw new DeploySetupError(`${method} ${url} returned HTTP ${response.status}; check OCTOPUS_API_KEY permissions`);
		}
		if (!response.ok) {
			throw new DeployFailureError(
				`${method} ${url} returned HTTP ${response.status}${text.trim() === "" ? "" : `: ${text.trim().slice(0, 300)}`}`,
			);
		}
		if (text.trim() === "") return {};
		return parsed(text, `${method} ${url}`);
	}
	async function list(config: Config, path: string): Promise<Record<string, unknown>[]> {
		const items: Record<string, unknown>[] = [];
		const join = path.includes("?") ? "&" : "?";
		for (let skip = 0; ; ) {
			const source = `GET ${path}`;
			const page = record(await api(config, "GET", `${path}${join}skip=${skip}&take=100`), source);
			if (!Array.isArray(page.Items)) throw new DeployFailureError(`${source}: missing Items`);
			for (const item of page.Items) items.push(record(item, `${source} item`));
			if (page.Items.length === 0) return items;
			skip += page.Items.length;
			if (typeof page.TotalResults !== "number") throw new DeployFailureError(`${source}: missing TotalResults`);
			if (skip >= page.TotalResults) return items;
		}
	}
	async function environmentId(config: Config, env: Env): Promise<string> {
		const all = await api(config, "GET", "/environments/all");
		if (!Array.isArray(all)) throw new DeployFailureError("GET /environments/all: expected an array");
		const found = all.map((item) => record(item, "environment")).filter((item) => item.Name === env);
		const id = found[0];
		if (id === undefined) throw new DeploySetupError(`Octopus space ${config.space} has no environment named ${env}`);
		if (found.length > 1) throw new DeploySetupError(`Octopus space ${config.space} has ${found.length} environments named ${env}`);
		return str(id, "Id", `environment ${env}`);
	}
	function release(value: Record<string, unknown>): Release {
		const version = str(value, "Version", "release");
		if (!/^[0-9a-f]{64}$/.test(version)) {
			throw new DeployFailureError(
				`release ${String(value.Id)}: version ${JSON.stringify(version)} is not an image digest (expected 64 lowercase hex)`,
			);
		}
		return {
			id: str(value, "Id", "release"),
			version,
			digest: `sha256:${version}`,
		};
	}
	async function releases(config: Config): Promise<Release[]> {
		return (await list(config, `/projects/${config.project}/releases`)).map(release);
	}
	async function task(config: Config, id: string): Promise<Task> {
		const value = record(await api(config, "GET", `/tasks/${id}`), `task ${id}`);
		const state = TASK_STATES.find((known) => known === value.State);
		if (state === undefined) throw new DeployFailureError(`task ${id}: unknown State ${JSON.stringify(value.State)}`);
		if (typeof value.HasPendingInterruptions !== "boolean") throw new DeployFailureError(`task ${id}: missing HasPendingInterruptions`);
		return { id, state, pending: value.HasPendingInterruptions };
	}
	async function attempts(config: Config, env: Env, envId: string): Promise<Attempt[]> {
		const known = new Map((await releases(config)).map((item) => [item.id, item]));
		const deployments: Deployment[] = (await list(config, `/deployments?projects=${config.project}&environments=${envId}`)).map((item) => {
			const id = str(item, "Id", "deployment");
			const created = str(item, "Created", `deployment ${id}`);
			if (Number.isNaN(Date.parse(created))) throw new DeployFailureError(`deployment ${id}: invalid Created ${JSON.stringify(created)}`);
			const comments = item.Comments;
			if (comments !== undefined && comments !== null && typeof comments !== "string") {
				throw new DeployFailureError(`deployment ${id}: Comments is not a string`);
			}
			return {
				id,
				releaseId: str(item, "ReleaseId", `deployment ${id}`),
				taskId: str(item, "TaskId", `deployment ${id}`),
				created,
				rollback: typeof comments === "string" && comments.split("\n").some((line) => line.trim() === rollbackMarker(env)),
			};
		});
		deployments.sort((a, b) => Date.parse(b.created) - Date.parse(a.created) || b.id.localeCompare(a.id));
		const result: Attempt[] = [];
		for (const deployment of deployments) {
			const found = known.get(deployment.releaseId);
			if (found === undefined)
				throw new DeployFailureError(`deployment ${deployment.id}: release ${deployment.releaseId} is not in project ${config.project}`);
			result.push({
				deployment,
				release: found,
				task: await task(config, deployment.taskId),
			});
		}
		return result;
	}
	const succeeded = (history: Attempt[]) => history.filter((item) => item.task.state === "Success");
	async function ensureRelease(config: Config, digest: string): Promise<Release> {
		const version = versionOf(digest);
		const existing = (await releases(config)).find((item) => item.version === version);
		if (existing !== undefined) return existing;
		const created = record(
			await api(config, "POST", "/releases", {
				ProjectId: config.project,
				Version: version,
				ReleaseNotes: `Deploy-Digest: ${digest}`,
				SelectedPackages: [],
			}),
			"POST /releases",
		);
		const result = release(created);
		if (result.digest !== digest) throw new DeployFailureError(`POST /releases: created release ${result.version}, expected ${version}`);
		return result;
	}
	async function deploy(config: Config, releaseId: string, envId: string, env: Env, rollback: boolean): Promise<string> {
		const created = record(
			await api(config, "POST", "/deployments", {
				ReleaseId: releaseId,
				EnvironmentId: envId,
				...(rollback ? { Comments: rollbackMarker(env) } : {}),
			}),
			"POST /deployments",
		);
		return str(created, "TaskId", "POST /deployments");
	}
	async function activeTasks(config: Config): Promise<Record<string, unknown>[]> {
		return list(config, "/tasks?states=Queued,Executing,Cancelling");
	}
	async function coalesce(config: Config, envId: string, keepTask: string | undefined): Promise<void> {
		const active = await activeTasks(config);
		const envTasks = new Set(
			(await list(config, `/deployments?projects=${config.project}&environments=${envId}`)).map((item) =>
				str(item, "TaskId", "deployment"),
			),
		);
		for (const item of active) {
			const id = str(item, "Id", "task");
			if (item.State !== "Queued" || item.Name !== "Deploy" || item.ProjectId !== config.project || !envTasks.has(id)) continue;
			if (id === keepTask) continue;
			await api(config, "POST", `/tasks/${id}/cancel`);
		}
	}
	async function capacity(config: Config): Promise<void> {
		const active = await activeTasks(config);
		if (active.length >= config.cap) {
			const ids = active.map((item) => str(item, "Id", "task"));
			throw new DeployFailureError(
				`Octopus has ${active.length} active tasks (${ids.join(", ")}), at the concurrency cap of ${config.cap}; retry when a task finishes`,
			);
		}
	}
	function metaUrl(env: Env): string | undefined {
		const name = `DEPLOY_${env.toUpperCase()}_META_URL`;
		// external: GitHub Actions sets an environment variable to an empty string when its repository variable is unset.
		const fromEnv = process.env[name];
		const value = options.metaUrl ?? (fromEnv === "" ? undefined : fromEnv);
		return value === undefined ? undefined : baseUrl(value, options.metaUrl === undefined ? name : "metaUrl");
	}
	async function liveDigest(url: string): Promise<{ digest: string | null; ready: boolean; detail: string }> {
		const get = async (path: string): Promise<Response | string> => {
			try {
				return await http(url + path, { signal: AbortSignal.timeout(10_000) });
			} catch (error) {
				return `GET ${url}${path} failed: ${message(error)}`;
			}
		};
		const endpoint = `${url}/api/v1/meta`;
		const response = await get("/api/v1/meta");
		if (typeof response === "string") return { digest: null, ready: false, detail: response };
		if (!response.ok)
			return {
				digest: null,
				ready: false,
				detail: `GET ${endpoint} returned HTTP ${response.status}`,
			};
		const body = record(parsed(await response.text(), endpoint), endpoint);
		if (typeof body.image_digest !== "string") throw new DeployFailureError(`${endpoint} returned no image_digest`);
		let digest: string;
		try {
			digest = parseDigest(body.image_digest);
		} catch (error) {
			throw new DeployFailureError(`${endpoint}: invalid image_digest: ${message(error)}`);
		}
		const ready = await get("/readyz");
		if (typeof ready === "string") return { digest, ready: false, detail: ready };
		if (!ready.ok)
			return {
				digest,
				ready: false,
				detail: `GET ${url}/readyz returned HTTP ${ready.status}`,
			};
		return { digest, ready: true, detail: "healthy" };
	}
	async function observe(
		config: Config,
		env: Env,
		envId: string,
	): Promise<{ status: DeployStatus; detail: string; serving: string | null }> {
		const history = await attempts(config, env, envId);
		const latest = history[0];
		const current = succeeded(history)[0];
		const serving = current === undefined ? null : current.release.digest;
		const none = {
			env,
			digest: null,
			rollout: "none",
			healthy: false,
		} satisfies DeployStatus;
		if (latest === undefined) return { status: none, detail: "no deployment", serving };
		const target = latest.release.digest;
		const pending = (detail: string, rollout: "progressing" | "failed" = "progressing") => ({
			status: {
				env,
				digest: serving ?? target,
				rollout,
				healthy: false,
			} satisfies DeployStatus,
			detail,
			serving,
		});
		if (latest.task.pending) return pending(`task ${latest.task.id} is awaiting manual intervention in Octopus`);
		if (latest.task.state === "Failed" || latest.task.state === "TimedOut")
			return pending(`task ${latest.task.id} ${latest.task.state}`, "failed");
		if (latest.task.state !== "Success") return pending(`task ${latest.task.id} is ${latest.task.state}`);
		const url = metaUrl(env);
		if (url === undefined) {
			return {
				status: { env, digest: target, rollout: "none", healthy: false },
				detail: "live checks are not configured",
				serving,
			};
		}
		const live = await liveDigest(url);
		if (live.digest !== target)
			return pending(live.digest === null ? live.detail : `${url}/api/v1/meta serves ${live.digest}, expected ${target}`);
		if (!live.ready) return pending(live.detail);
		return {
			status: { env, digest: target, rollout: "complete", healthy: true },
			detail: "healthy",
			serving,
		};
	}
	async function waitForTask(config: Config, env: Env, taskId: string, digest: string): Promise<"done" | "approval"> {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const current = await task(config, taskId);
			if (env === "prod" && current.pending) return "approval";
			if (current.state === "Success") return "done";
			if (current.state === "Failed" || current.state === "TimedOut" || current.state === "Canceled") {
				throw new DeployFailureError(`${env}: deployment of ${digest} ended ${current.state} (task ${taskId})`);
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new DeployFailureError(`${env}: timed out waiting for task ${taskId} (${current.state})`);
			await Bun.sleep(Math.min(pollIntervalMs, remaining));
		}
	}
	async function waitForLive(config: Config, env: Env, envId: string, digest: string): Promise<void> {
		if (metaUrl(env) === undefined) return;
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const observed = await observe(config, env, envId);
			if (observed.status.healthy && observed.status.digest === digest) return;
			if (observed.status.rollout === "failed") throw new DeployFailureError(`${env}: deployment failed: ${observed.detail}`);
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new DeployFailureError(`${env}: timed out waiting for ${digest}: ${observed.detail}`);
			await Bun.sleep(Math.min(pollIntervalMs, remaining));
		}
	}
	function revisionOf(env: Env): string | undefined {
		const path = join(repoRoot, ENVS, env, "revision");
		if (!existsSync(path)) return undefined;
		return parseRevision(readFileSync(path, "utf8"), `${ENVS}/${env}/revision`);
	}
	function checkProdInfra(): void {
		const preprod = revisionOf("preprod");
		const prod = revisionOf("prod");
		if ((preprod === undefined) !== (prod === undefined)) {
			throw new DeploySetupError(
				`missing ${ENVS}/${preprod === undefined ? "preprod" : "prod"}/revision; preprod and prod must both pin a revision`,
			);
		}
		if (preprod !== undefined && prod !== undefined && preprod !== prod) {
			throw new DeployFailureError(
				`prod: infrastructure revision ${prod} lags preprod revision ${preprod}; land the preprod infrastructure revision in prod and run ./deploy infra prod before promoting the app`,
			);
		}
	}
	async function startDeployment(
		config: Config,
		env: Env,
		envId: string,
		digest: string,
		rollback: boolean,
	): Promise<{ summary: string } | undefined> {
		const history = await attempts(config, env, envId);
		const latest = history[0];
		let taskId: string;
		if (latest !== undefined && latest.release.digest === digest && ["Queued", "Executing"].includes(latest.task.state)) {
			taskId = latest.task.id;
			await coalesce(config, envId, taskId);
		} else {
			await coalesce(config, envId, undefined);
			await capacity(config);
			const target = await ensureRelease(config, digest);
			taskId = await deploy(config, target.id, envId, env, rollback);
		}
		if ((await waitForTask(config, env, taskId, digest)) === "approval") {
			return {
				summary: `${env}: deployment of ${digest} (task ${taskId}) is awaiting manual approval in Octopus`,
			};
		}
		await waitForLive(config, env, envId, digest);
		return undefined;
	}
	async function render(env: Env, digest: string | null): Promise<{ text: string; count: number }> {
		const values = join(repoRoot, "ops/deploy/values", `${env}.yaml`);
		if (!existsSync(values)) throw new DeploySetupError(`missing ${values}`);
		const chart = join(repoRoot, "ops/deploy/chart");
		const command = ["helm", "template", "maf", chart, "--namespace", "app", "-f", join(chart, "values.yaml"), "-f", values];
		if (digest !== null) command.push("--set-string", `image.digest=${digest}`);
		const flags = join(repoRoot, "ops/deploy/flags/flags.json");
		if (existsSync(flags)) command.push("--set-file", `flagd.flags=${flags}`);
		const rendered = await check(command);
		let count = 0;
		const text = rendered
			.split(/^---\s*$/m)
			.filter((doc) => doc.trim() !== "")
			.map((doc) => {
				const manifest = record(parsed(doc, `${env} rendered chart`, true), `${env} rendered chart`);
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
		const path = join(repoRoot, ENVS, env);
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
	async function pinnedInfra<T>(env: Env, scratch: string, action: (dir: string) => Promise<T>): Promise<T> {
		const source = infraDir(env);
		if (source === undefined) throw new DeploySetupError(`missing infrastructure directory ${join(repoRoot, ENVS, env)}`);
		const file = join(source, "revision");
		if (!existsSync(file)) throw new DeploySetupError(`missing ${ENVS}/${env}/revision`);
		const revision = parseRevision(readFileSync(file, "utf8"), `${ENVS}/${env}/revision`);
		let kind = await run(["git", "cat-file", "-t", revision]);
		if (kind.code !== 0 && (await git(["rev-parse", "--is-shallow-repository"])).trim() === "true") {
			const remotes = (await git(["remote"])).split("\n").filter((line) => line !== "");
			if (remotes.includes("origin")) {
				await git(["fetch", "--unshallow", "--no-tags", "--no-write-fetch-head", "origin"]);
				kind = await run(["git", "cat-file", "-t", revision]);
			}
		}
		if (kind.code !== 0 || kind.stdout.trim() !== "commit") {
			throw new DeploySetupError(`${ENVS}/${env}/revision: revision ${revision} is not a commit in this repository`);
		}
		const root = join(scratch, "pinned");
		const archive = join(scratch, "pinned.tar");
		mkdirSync(root);
		await git(["archive", "--format=tar", `--output=${archive}`, revision, "infra/terraform/modules", "infra/terraform/contract"]);
		await check(["tar", "-xf", archive, "-C", root]);
		const target = join(root, ENVS, env);
		cpSync(source, target, {
			recursive: true,
			filter: (f) => basename(f) !== ".terraform" && !basename(f).includes(".tfstate"),
		});
		return action(target);
	}
	return {
		async plan(value) {
			const env = environment(value);
			const config = octopusConfig();
			const envId = await environmentId(config, env);
			const history = await attempts(config, env, envId);
			const current = succeeded(history)[0];
			const serving = current === undefined ? null : current.release.digest;
			const values = join(repoRoot, "ops/deploy/values", `${env}.yaml`);
			if (!existsSync(values)) throw new DeploySetupError(`missing ${values}`);
			const desiredDigest = storedDigest(readFileSync(values, "utf8"), values) ?? serving;
			const desired = await render(env, desiredDigest);
			let result = `${env}: rendered ${desired.count} resources; Octopus serves ${serving === null ? "no release" : serving}`;
			const latest = history[0];
			if (latest !== undefined && latest.release.digest !== serving) {
				result += `; latest deployment ${latest.release.digest} is ${latest.task.pending ? "awaiting manual intervention" : latest.task.state}`;
			}
			return temporary(async (dir) => {
				if (serving !== null && desiredDigest !== null) {
					const deployed = await render(env, serving);
					writeFileSync(join(dir, "current.yaml"), deployed.text);
					writeFileSync(join(dir, "desired.yaml"), desired.text);
					const diff = await run([
						"git",
						"diff",
						"--no-index",
						"--no-ext-diff",
						"--no-color",
						"--",
						join(dir, "current.yaml"),
						join(dir, "desired.yaml"),
					]);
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
							throw new DeployFailureError(
								`tofu ${init.code === 0 ? "plan" : "init"} failed with exit code ${planned.code}${detail === "" ? "" : `: ${detail}`}`,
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
			return temporary(async (dir) =>
				pinnedInfra(env, dir, async (path) => {
					const plan = join(dir, "infra.tfplan");
					const tofu = (...args: string[]) => check(["tofu", `-chdir=${path}`, ...args]);
					await tofu("init", "-input=false", "-lockfile=readonly");
					await tofu("plan", "-input=false", "-no-color", `-out=${plan}`);
					const destroys = destructiveChanges(parsed(await tofu("show", "-json", plan), "tofu show"));
					if (destroys.length > 0)
						throw new DeployFailureError(`${env}: refusing to delete or replace infrastructure: ${destroys.join(", ")}`);
					await tofu("apply", "-input=false", "-no-color", plan);
					const revision = parseRevision(readFileSync(join(path, "revision"), "utf8"), `${ENVS}/${env}/revision`);
					return {
						summary: `${env}: infrastructure applied from ${ENVS}/${env} at revision ${revision}`,
					};
				}),
			);
		},
		async promote(value, input) {
			const env = environment(value);
			const digest = parseDigest(input);
			if (digest === UNRELEASED) throw new DeploySetupError(`invalid digest ${digest}: this value marks an unreleased environment`);
			const config = octopusConfig();
			metaUrl(env);
			if (env === "prod") checkProdInfra();
			const envId = await environmentId(config, env);
			const history = await attempts(config, env, envId);
			const latest = history[0];
			const serving = succeeded(history)[0];
			const active = latest !== undefined && ["Queued", "Executing", "Cancelling"].includes(latest.task.state);
			if (latest !== undefined && latest.release.digest === digest && env === "prod" && latest.task.pending) {
				return {
					summary: `${env}: deployment of ${digest} (task ${latest.task.id}) is awaiting manual approval in Octopus`,
				};
			}
			if (serving !== undefined && serving.release.digest === digest && !(active && latest.release.digest !== digest)) {
				await waitForLive(config, env, envId, digest);
				return { summary: `${env}: already at ${digest}` };
			}
			const waiting = await startDeployment(config, env, envId, digest, false);
			return waiting ?? { summary: `${env}: promoted ${digest}` };
		},
		async rollback(value) {
			const env = environment(value);
			const config = octopusConfig();
			metaUrl(env);
			const envId = await environmentId(config, env);
			const history = await attempts(config, env, envId);
			const missing = () => new DeployFailureError(`${env}: no previous release to roll back to`);
			const latest = history[0];
			if (latest === undefined) throw missing();
			const done = succeeded(history);
			const current = done[0];
			if (current === undefined) throw missing();
			const previous = done.find((item) => item.release.digest !== current.release.digest);
			if (current.deployment.rollback) {
				await waitForLive(config, env, envId, current.release.digest);
				return {
					summary: `${env}: already rolled back to ${current.release.digest}`,
				};
			}
			if (latest.deployment.rollback && ["Queued", "Executing"].includes(latest.task.state)) {
				const digest = latest.release.digest;
				if ((await waitForTask(config, env, latest.task.id, digest)) === "approval") {
					return {
						summary: `${env}: rollback to ${digest} (task ${latest.task.id}) is awaiting manual approval in Octopus`,
					};
				}
				await waitForLive(config, env, envId, digest);
				return { summary: `${env}: rolled back to ${digest}` };
			}
			if (previous === undefined) throw missing();
			const waiting = await startDeployment(config, env, envId, previous.release.digest, true);
			return (
				waiting ?? {
					summary: `${env}: rolled back to ${previous.release.digest}`,
				}
			);
		},
		async status(value) {
			const env = environment(value);
			const config = octopusConfig();
			const envId = await environmentId(config, env);
			return (await observe(config, env, envId)).status;
		},
	};
}
