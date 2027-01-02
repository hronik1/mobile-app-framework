import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runDriverConformance } from "./conformance";
import { type DeployDriver, DeployFailureError, DeploySetupError, isRecord } from "./contract";

const repo = resolve(import.meta.dir, "../../..");

type RunOptions = { input?: string; env?: Record<string, string> };
type DriverOptions = {
	run?: (command: readonly string[], options?: RunOptions) => Promise<{ code: number; stdout: string; stderr: string }>;
	metaUrl?: string;
	timeoutMs?: number;
	pollIntervalMs?: number;
};
type OctopusModule = {
	createDriver: (repoRoot: string, options?: DriverOptions) => DeployDriver;
	runCommand: (
		repoRoot: string,
		command: readonly string[],
		opts?: RunOptions,
	) => Promise<{ code: number; stdout: string; stderr: string }>;
};

function octopusModulePath(): string | undefined {
	const candidates = ["ops/deploy/drivers/octopus/index.ts", "ops/deploy/driver-templates/octopus/index.ts"];
	return candidates.map((candidate) => join(repo, candidate)).find((candidate) => existsSync(candidate));
}

const modulePath = octopusModulePath();
const loaded: unknown = modulePath === undefined ? undefined : await import(modulePath);
if (
	modulePath !== undefined &&
	(!isRecord(loaded) || typeof loaded.createDriver !== "function" || typeof loaded.runCommand !== "function")
) {
	throw new Error(`${modulePath}: expected exported createDriver and runCommand functions`);
}
const octopusModule = loaded as OctopusModule | undefined;
const createDriver: OctopusModule["createDriver"] = (repoRoot, options) => {
	if (octopusModule === undefined) throw new Error("octopus driver is not installed");
	return octopusModule.createDriver(repoRoot, options);
};
const runCommand: OctopusModule["runCommand"] = (repoRoot, command, opts) => {
	if (octopusModule === undefined) throw new Error("octopus driver is not installed");
	return octopusModule.runCommand(repoRoot, command, opts);
};
const driverTest = modulePath === undefined ? test.skip : test;
const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;
const C = `sha256:${"c".repeat(64)}`;
const SPACE = "Spaces-1";
const PROJECT = "Projects-1";
const KEY = "API-TESTKEY";
type EnvName = "preprod" | "prod";
type TaskState = "Queued" | "Executing" | "Success" | "Failed" | "Canceled";
type MockRelease = { Id: string; Version: string; ProjectId: string };
type MockTask = {
	Id: string;
	State: TaskState;
	Name: string;
	ProjectId: string;
	EnvironmentId: string;
	HasPendingInterruptions: boolean;
};
type MockDeployment = {
	Id: string;
	ReleaseId: string;
	EnvironmentId: string;
	TaskId: string;
	Created: string;
	Comments: string | null;
};
let temp: string;
let root: string;
let octopus: ReturnType<typeof Bun.serve>;
let meta: ReturnType<typeof Bun.serve>;
let releases: MockRelease[];
let tasks: MockTask[];
let deployments: MockDeployment[];
let requests: string[];
let live: Record<EnvName, string | null>;
let autoComplete: boolean;
let clock: number;
let tofuCalls: string[];
let tofuActions: string[] | undefined;
const saved = new Map<string, string | undefined>();
const ENV_VARS = ["OCTOPUS_URL", "OCTOPUS_API_KEY", "OCTOPUS_SPACE_ID", "OCTOPUS_PROJECT_ID", "OCTOPUS_CONCURRENCY_CAP"];
const envId = (env: EnvName) => (env === "preprod" ? "Environments-1" : "Environments-2");
const envName = (id: string): EnvName => (id === "Environments-1" ? "preprod" : "prod");
function page(items: unknown[], url: URL) {
	const skip = Number(url.searchParams.get("skip") ?? "0");
	const take = Number(url.searchParams.get("take") ?? "30");
	return Response.json({
		Items: items.slice(skip, skip + take),
		TotalResults: items.length,
		ItemsPerPage: take,
	});
}
function complete(task: MockTask) {
	task.State = "Success";
	task.HasPendingInterruptions = false;
	const deployment = deployments.find((item) => item.TaskId === task.Id);
	if (deployment === undefined) throw new Error(`no deployment for ${task.Id}`);
	const release = releases.find((item) => item.Id === deployment.ReleaseId);
	if (release === undefined) throw new Error(`no release for ${deployment.ReleaseId}`);
	live[envName(deployment.EnvironmentId)] = `sha256:${release.Version}`;
}
function addRelease(digest: string) {
	const release = {
		Id: `Releases-${releases.length + 1}`,
		Version: digest.slice(7),
		ProjectId: PROJECT,
	};
	releases.push(release);
	return release;
}
function addDeployment(releaseId: string, environment: string, state: TaskState, comments: string | null = null, pending = false) {
	clock += 1000;
	const task: MockTask = {
		Id: `ServerTasks-${tasks.length + 1}`,
		State: state,
		Name: "Deploy",
		ProjectId: PROJECT,
		EnvironmentId: environment,
		HasPendingInterruptions: pending,
	};
	tasks.push(task);
	deployments.push({
		Id: `Deployments-${deployments.length + 1}`,
		ReleaseId: releaseId,
		EnvironmentId: environment,
		TaskId: task.Id,
		Created: new Date(clock).toISOString(),
		Comments: comments,
	});
	return task;
}
async function body(request: Request): Promise<Record<string, unknown>> {
	const value: unknown = await request.json();
	if (typeof value !== "object" || value === null) throw new Error("expected JSON object body");
	return value as Record<string, unknown>;
}
beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "maf-octopus-test-"));
	root = join(temp, "repo");
	mkdirSync(join(root, "ops"), { recursive: true });
	cpSync(join(repo, "ops/deploy"), join(root, "ops/deploy"), {
		recursive: true,
	});
	symlinkSync(join(repo, "packages"), join(root, "packages"));
	cpSync(join(repo, "infra"), join(root, "infra"), {
		recursive: true,
		filter: (source) => !source.split("/").includes(".terraform"),
	});
	writeFileSync(join(root, ".gitignore"), "packages\n**/.terraform/\n");
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd: root });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
		return result.stdout.toString().trim();
	};
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Deploy Test");
	git("config", "user.email", "deploy@example.com");
	git("add", ".");
	git("commit", "-qm", "initial");
	const pinned = git("rev-parse", "HEAD");
	for (const env of ["sandbox", "preprod", "prod"]) writeFileSync(join(root, "infra/terraform/envs", env, "revision"), `${pinned}\n`);
	git("commit", "-qam", "pin environment revisions");
	releases = [];
	tasks = [];
	deployments = [];
	requests = [];
	live = { preprod: null, prod: null };
	autoComplete = true;
	clock = Date.UTC(2027, 0, 1);
	tofuCalls = [];
	tofuActions = undefined;
	octopus = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const path = url.pathname;
			requests.push(`${request.method} ${path}`);
			if (request.headers.get("X-Octopus-ApiKey") !== KEY) return Response.json({ ErrorMessage: "bad key" }, { status: 401 });
			const prefix = `/api/${SPACE}`;
			if (!path.startsWith(prefix)) return new Response("not found", { status: 404 });
			const rest = path.slice(prefix.length);
			if (rest === "/environments/all") {
				return Response.json([
					{ Id: "Environments-1", Name: "preprod" },
					{ Id: "Environments-2", Name: "prod" },
				]);
			}
			if (rest === `/projects/${PROJECT}/releases`) return page(releases, url);
			if (rest === "/releases" && request.method === "POST") {
				const input = await body(request);
				if (typeof input.Version !== "string" || input.ProjectId !== PROJECT) return new Response("bad release", { status: 400 });
				if (releases.some((item) => item.Version === input.Version)) return new Response("duplicate version", { status: 400 });
				return Response.json(addRelease(`sha256:${input.Version}`), {
					status: 201,
				});
			}
			if (rest === "/deployments" && request.method === "GET") {
				if (url.searchParams.get("projects") !== PROJECT) return new Response("missing projects filter", { status: 400 });
				return page(
					deployments.filter((item) => item.EnvironmentId === url.searchParams.get("environments")),
					url,
				);
			}
			if (rest === "/deployments" && request.method === "POST") {
				const input = await body(request);
				if (typeof input.ReleaseId !== "string" || typeof input.EnvironmentId !== "string")
					return new Response("bad deployment", { status: 400 });
				const comments = typeof input.Comments === "string" ? input.Comments : null;
				const task = addDeployment(input.ReleaseId, input.EnvironmentId, autoComplete ? "Executing" : "Queued", comments);
				if (autoComplete) complete(task);
				return Response.json({ TaskId: task.Id }, { status: 201 });
			}
			if (rest === "/tasks") {
				const states = (url.searchParams.get("states") ?? "").split(",");
				return page(
					tasks.filter((item) => states.includes(item.State)),
					url,
				);
			}
			const taskMatch = /^\/tasks\/([^/]+)(\/cancel)?$/.exec(rest);
			if (taskMatch !== null) {
				const task = tasks.find((item) => item.Id === taskMatch[1]);
				if (task === undefined) return new Response("no task", { status: 404 });
				if (taskMatch[2] === "/cancel") {
					if (request.method !== "POST") return new Response("method", { status: 405 });
					if (task.State === "Queued") task.State = "Canceled";
					return Response.json({});
				}
				return Response.json(task);
			}
			if (rest.startsWith("/interruptions"))
				return new Response("interruptions must not be submitted", {
					status: 500,
				});
			return new Response(`unhandled ${rest}`, { status: 404 });
		},
	});
	meta = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname.endsWith("/readyz")) return Response.json({ status: "ok" });
			if (!url.pathname.endsWith("/api/v1/meta")) return new Response("not found", { status: 404 });
			return Response.json({
				image_digest: live.preprod ?? `sha256:${"0".repeat(64)}`,
			});
		},
	});
	for (const name of ENV_VARS) saved.set(name, process.env[name]);
	process.env.OCTOPUS_URL = octopus.url.origin;
	process.env.OCTOPUS_API_KEY = KEY;
	process.env.OCTOPUS_SPACE_ID = SPACE;
	process.env.OCTOPUS_PROJECT_ID = PROJECT;
	delete process.env.OCTOPUS_CONCURRENCY_CAP;
});
afterEach(async () => {
	await octopus.stop(true);
	await meta.stop(true);
	rmSync(temp, { recursive: true, force: true });
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});
function driver() {
	return createDriver(root, {
		metaUrl: meta.url.origin,
		timeoutMs: 2000,
		pollIntervalMs: 10,
		async run(command, opts = {}) {
			if (command[0] === "tofu") {
				const action = command[2];
				if (action === undefined) throw new Error("tofu command has no action");
				tofuCalls.push(action);
				const stdout =
					action === "show"
						? JSON.stringify({
								format_version: "1.0",
								resource_changes:
									tofuActions === undefined
										? []
										: [
												{
													address: "example.database",
													change: { actions: tofuActions },
												},
											],
							})
						: "";
				return { code: 0, stdout, stderr: "" };
			}
			return runCommand(root, command, opts);
		},
	});
}
const posts = (path: string) => requests.filter((item) => item === `POST /api/${SPACE}${path}`).length;
driverTest(
	"octopus passes driver conformance against a local Octopus API mock",
	async () => {
		const steps = await runDriverConformance(driver(), {
			env: "preprod",
			metaUrl: meta.url.origin,
			digestA: A,
			digestB: B,
		});
		expect(steps).toContain("repeat rollback");
		expect(releases.length).toBe(2);
	},
	60_000,
);
driverTest("missing or malformed Octopus configuration fails at the boundary", async () => {
	const d = driver();
	for (const name of ["OCTOPUS_URL", "OCTOPUS_API_KEY", "OCTOPUS_SPACE_ID", "OCTOPUS_PROJECT_ID"]) {
		const value = process.env[name];
		delete process.env[name];
		await expect(d.status("preprod")).rejects.toThrow(`${name} is missing or empty`);
		process.env[name] = "  ";
		await expect(d.status("preprod")).rejects.toBeInstanceOf(DeploySetupError);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	process.env.OCTOPUS_URL = "not a url";
	await expect(d.status("preprod")).rejects.toThrow("OCTOPUS_URL: invalid URL");
	process.env.OCTOPUS_URL = octopus.url.origin;
	process.env.OCTOPUS_CONCURRENCY_CAP = "0";
	await expect(d.promote("preprod", A)).rejects.toThrow("OCTOPUS_CONCURRENCY_CAP");
	delete process.env.OCTOPUS_CONCURRENCY_CAP;
	process.env.OCTOPUS_API_KEY = "API-WRONG";
	await expect(d.status("preprod")).rejects.toThrow("HTTP 401");
	await expect(d.status("preprod")).rejects.toBeInstanceOf(DeploySetupError);
});
driverTest("invalid Octopus responses fail instead of being treated as empty", async () => {
	const broken = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({ Items: "nope", TotalResults: 0 }),
	});
	try {
		process.env.OCTOPUS_URL = broken.url.origin;
		await expect(driver().status("preprod")).rejects.toBeInstanceOf(DeployFailureError);
	} finally {
		await broken.stop(true);
	}
});
driverTest("repeated promote and rollback do not duplicate releases or roll forward", async () => {
	const d = driver();
	await d.promote("preprod", A);
	await d.promote("preprod", B);
	expect((await d.rollback("preprod")).summary).toContain(`rolled back to ${A}`);
	const count = deployments.length;
	expect((await d.rollback("preprod")).summary).toContain(`already rolled back to ${A}`);
	expect(deployments.length).toBe(count);
	expect(live.preprod).toBe(A);
	expect((await d.promote("preprod", A)).summary).toContain(`already at ${A}`);
	expect(deployments.length).toBe(count);
	expect(releases.length).toBe(2);
	await d.promote("preprod", C);
	await d.promote("preprod", B);
	await d.rollback("preprod");
	expect(live.preprod).toBe(C);
});
driverTest("promote cancels superseded queued deployments for the same environment", async () => {
	const d = driver();
	await d.promote("preprod", A);
	autoComplete = false;
	const stale = addDeployment(addRelease(B).Id, envId("preprod"), "Queued");
	const other = addDeployment(addRelease(C).Id, envId("prod"), "Queued");
	autoComplete = true;
	await d.promote("preprod", C);
	expect(stale.State).toBe("Canceled");
	expect(other.State).toBe("Queued");
	expect(live.preprod).toBe(C);
});
driverTest("promote refuses to exceed the concurrency cap", async () => {
	const d = driver();
	for (let i = 0; i < 5; i++) addDeployment(addRelease(`sha256:${String(i).repeat(64)}`).Id, envId("prod"), "Executing");
	const before = deployments.length;
	await expect(d.promote("preprod", A)).rejects.toThrow("concurrency cap of 5");
	expect(deployments.length).toBe(before);
	process.env.OCTOPUS_CONCURRENCY_CAP = "6";
	await d.promote("preprod", A);
	expect(live.preprod).toBe(A);
});
driverTest("prod deployment awaiting manual intervention is reported and never approved", async () => {
	const d = driver();
	autoComplete = false;
	const pending = addDeployment(addRelease(A).Id, envId("prod"), "Executing", null, true);
	const result = await d.promote("prod", A);
	expect(result.summary).toContain("awaiting manual approval in Octopus");
	expect(pending.HasPendingInterruptions).toBe(true);
	expect(requests.some((item) => item.includes("interruptions"))).toBe(false);
	expect(posts("/deployments")).toBe(0);
	const status = await d.status("prod");
	expect(status.rollout).toBe("progressing");
	expect(status.healthy).toBe(false);
});
driverTest("prod promotion is blocked while the prod infrastructure revision lags preprod", async () => {
	const d = driver();
	writeFileSync(join(root, "infra/terraform/envs/prod/revision"), `${"1".repeat(40)}\n`);
	await expect(d.promote("prod", A)).rejects.toThrow("lags preprod revision");
	expect(posts("/deployments")).toBe(0);
	expect(posts("/releases")).toBe(0);
});
driverTest.each([[["delete", "create"]], [["delete"]]])("infra refuses actions %j without applying", async (actions) => {
	tofuActions = actions;
	const result = driver().infra("preprod");
	await expect(result).rejects.toBeInstanceOf(DeployFailureError);
	await expect(result).rejects.toThrow("preprod: refusing to delete or replace infrastructure: example.database");
	expect(tofuCalls).toContain("show");
	expect(tofuCalls).not.toContain("apply");
});
driverTest("plan reports the Octopus release and writes nothing", async () => {
	const d = driver();
	await d.promote("preprod", A);
	const before = deployments.length;
	const summary = (await d.plan("preprod")).summary;
	expect(summary).toContain(`Octopus serves ${A}`);
	expect(deployments.length).toBe(before);
	expect(tofuCalls).not.toContain("apply");
});
