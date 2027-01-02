import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runDriverConformance } from "./conformance";
import { type DeployDriver, DeployFailureError, DeploySetupError, isRecord } from "./contract";

const repo = resolve(import.meta.dir, "../../..");

type RunOptions = { input?: string; env?: Record<string, string> };
type DriverOptions = {
	run?: (command: readonly string[], options?: RunOptions) => Promise<{ code: number; stdout: string; stderr: string }>;
	metaUrl?: string;
	kubeContext?: string;
	timeoutMs?: number;
	pollIntervalMs?: number;
};
type ActionsArgoModule = {
	createDriver: (repoRoot: string, options?: DriverOptions) => DeployDriver;
	runCommand: (
		repoRoot: string,
		command: readonly string[],
		opts?: RunOptions,
	) => Promise<{ code: number; stdout: string; stderr: string }>;
};

const modulePath = join(repo, "ops/deploy/drivers/actions-argo/index.ts");
const installed = existsSync(modulePath);
const loaded: unknown = installed ? await import(modulePath) : undefined;
if (installed && (!isRecord(loaded) || typeof loaded.createDriver !== "function" || typeof loaded.runCommand !== "function")) {
	throw new Error(`${modulePath}: expected exported createDriver and runCommand functions`);
}
const actionsArgoModule = loaded as ActionsArgoModule | undefined;
const createDriver: ActionsArgoModule["createDriver"] = (repoRoot, options) => {
	if (actionsArgoModule === undefined) throw new Error("actions-argo driver is not installed");
	return actionsArgoModule.createDriver(repoRoot, options);
};
const runCommand: ActionsArgoModule["runCommand"] = (repoRoot, command, opts) => {
	if (actionsArgoModule === undefined) throw new Error("actions-argo driver is not installed");
	return actionsArgoModule.runCommand(repoRoot, command, opts);
};
const driverTest = installed ? test : test.skip;
const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;
let temp: string;
let root: string;
let origin: string;
let server: ReturnType<typeof Bun.serve>;
let calls: string[][];
let prs: Map<string, string>;
let healthy: boolean;
let argoRevision: string | undefined;

function run(args: string[], cwd = root): string {
	const result = Bun.spawnSync(args, { cwd });
	if (result.exitCode !== 0) throw new Error(`${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}
const git = (...args: string[]) => run(["git", ...args]);
const remote = (branch: string) => run(["git", "--git-dir", origin, "rev-parse", `refs/heads/${branch}`]);
const remoteDigest = (branch: string, env: "preprod" | "prod") => {
	const values = Bun.YAML.parse(run(["git", "--git-dir", origin, "show", `refs/heads/${branch}:ops/deploy/values/${env}.yaml`]));
	if (!isRecord(values) || !isRecord(values.image) || typeof values.image.digest !== "string") {
		throw new Error(`missing image.digest in ${branch}`);
	}
	return values.image.digest;
};

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), "maf-actions-argo-test-"));
	root = join(temp, "repo");
	origin = join(temp, "origin.git");
	run(["git", "init", "-q", "--bare", "-b", "main", origin], temp);
	mkdirSync(join(root, "ops"), { recursive: true });
	cpSync(join(repo, "ops/deploy"), join(root, "ops/deploy"), {
		recursive: true,
	});
	cpSync(join(repo, "framework.yml"), join(root, "framework.yml"));
	symlinkSync(join(repo, "packages"), join(root, "packages"));
	cpSync(join(repo, "infra"), join(root, "infra"), { recursive: true, filter: (source) => !source.split("/").includes(".terraform") });
	writeFileSync(join(root, ".gitignore"), "packages\n**/.terraform/\n");
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Deploy Test");
	git("config", "user.email", "deploy@example.com");
	git("add", ".");
	git("commit", "-qm", "initial");
	const pinned = git("rev-parse", "HEAD");
	for (const env of ["sandbox", "preprod", "prod"]) {
		writeFileSync(join(root, "infra/terraform/envs", env, "revision"), `${pinned}\n`);
	}
	git("commit", "-qam", "pin environment revisions");
	git("remote", "add", "origin", origin);
	git("push", "-q", "origin", "main");
	calls = [];
	prs = new Map();
	healthy = true;
	argoRevision = undefined;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/readyz") return Response.json({ status: healthy ? "ok" : "unavailable" }, { status: healthy ? 200 : 503 });
			if (path !== "/api/v1/meta") return new Response("not found", { status: 404 });
			return Response.json({
				image_digest: remoteDigest("env/preprod", "preprod"),
			});
		},
	});
});

afterEach(async () => {
	await server.stop(true);
	rmSync(temp, { recursive: true, force: true });
});

function driver(live = true, kube = false) {
	return createDriver(root, {
		...(live ? { metaUrl: server.url.origin } : {}),
		...(kube ? { kubeContext: "test" } : {}),
		timeoutMs: 0,
		async run(command, options = {}) {
			calls.push([...command]);
			const [tool, ...args] = command;
			const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
			if (tool === "gh") {
				const head = args[args.indexOf("--head") + 1];
				if (head === undefined) throw new Error("gh called without --head");
				if (args[1] === "list") {
					const url = prs.get(head);
					return ok(JSON.stringify(url === undefined ? [] : [{ url }]));
				}
				if (args[1] === "create") {
					if (args[args.indexOf("--base") + 1] !== "main") throw new Error("production PR must target main");
					const url = `https://example.com/pull/${prs.size + 1}`;
					prs.set(head, url);
					return ok(url);
				}
			}
			if (tool === "tofu") {
				if (args[1] === "show") return ok(JSON.stringify({ format_version: "1.0", resource_changes: [] }));
				return ok(`tofu ${args[1]}`);
			}
			if (tool === "kubectl") {
				if (args.includes("applications.argoproj.io")) {
					const revision = argoRevision ?? remote("env/preprod");
					return ok(JSON.stringify({ status: { sync: { status: "Synced", revision }, health: { status: "Healthy" } } }));
				}
				const api = { name: "api", image: `backend@${remoteDigest("env/preprod", "preprod")}` };
				return ok(JSON.stringify({ spec: { template: { spec: { containers: [api] } } }, status: { phase: "Healthy" } }));
			}
			if (tool === "gh" || tool === "terraform") throw new Error(`unexpected command ${command.join(" ")}`);
			return runCommand(root, command, options);
		},
	});
}

driverTest(
	"actions-argo passes driver conformance against git and HTTP",
	async () => {
		await runDriverConformance(driver(), {
			env: "preprod",
			metaUrl: server.url.origin,
			digestA: A,
			digestB: B,
		});
	},
	60_000,
);

driverTest(
	"preprod promotion and rollback change only the deployment branch",
	async () => {
		const d = driver();
		await d.promote("preprod", A);
		await d.promote("preprod", B);
		const promoted = remote("env/preprod");
		await d.promote("preprod", B);
		expect(remote("env/preprod")).toBe(promoted);
		expect(remoteDigest("env/preprod", "preprod")).toBe(B);
		expect(run(["git", "--git-dir", origin, "ls-tree", "--name-only", "env/preprod"])).toBe("ops");

		writeFileSync(
			join(root, "ops/deploy/values/preprod.yaml"),
			readFileSync(join(root, "ops/deploy/values/preprod.yaml"), "utf8").replace("replicas: 1", "replicas: 3"),
		);
		git("commit", "-qam", "change preprod configuration");
		git("push", "-q", "origin", "main");
		const updatedMain = git("rev-parse", "main");
		await d.promote("preprod", B);
		expect(run(["git", "--git-dir", origin, "show", "env/preprod:ops/deploy/values/preprod.yaml"])).toContain("replicas: 3");

		calls = [];
		await d.rollback("preprod");
		expect(remoteDigest("env/preprod", "preprod")).toBe(A);
		expect(calls.some((command) => command[0] === "tofu" || command[0] === "terraform")).toBe(false);
		expect(remote("main")).toBe(updatedMain);
		expect(git("status", "--porcelain")).toBe("");
	},
	60_000,
);

type Land = "ff" | "squash" | "rebase" | "no-ff";

function mergeProduction(branch: string, land: Land = "ff") {
	git("fetch", "-q", "origin", branch);
	if (land === "squash") {
		git("merge", "-q", "--squash", "FETCH_HEAD");
		git("commit", "-qm", git("log", "-1", "--format=%B", "FETCH_HEAD"));
	} else if (land === "rebase") {
		git("checkout", "-q", "-B", "land", "FETCH_HEAD");
		git("rebase", "-q", "main");
		git("checkout", "-q", "main");
		git("merge", "-q", "--ff-only", "land");
	} else if (land === "no-ff") {
		git("merge", "-q", "--no-ff", "--no-edit", "-m", "Merge pull request", "FETCH_HEAD");
	} else {
		git("merge", "-q", "--ff-only", "FETCH_HEAD");
	}
	git("push", "-q", "origin", "main");
}

driverTest(
	"production promotion and rollback open pull requests without changing main",
	async () => {
		const d = driver(false);
		const initial = remote("main");
		await d.promote("prod", A);
		const branchA = `deploy/prod-${A.slice(7, 19)}`;
		expect(remoteDigest(branchA, "prod")).toBe(A);
		await d.promote("prod", A);
		expect(prs.size).toBe(1);
		expect(remote("main")).toBe(initial);

		mergeProduction(branchA);
		prs.clear();
		await d.promote("prod", A);
		expect(prs.size).toBe(0);

		await d.promote("prod", B);
		const branchB = `deploy/prod-${B.slice(7, 19)}`;
		mergeProduction(branchB);
		const beforeRollback = remote("main");
		prs.clear();
		await d.rollback("prod");
		const rollback = `deploy/prod-rollback-${A.slice(7, 19)}`;
		expect(remoteDigest(rollback, "prod")).toBe(A);
		expect(remote("main")).toBe(beforeRollback);

		mergeProduction(rollback);
		prs.clear();
		await d.rollback("prod");
		expect(prs.size).toBe(0);
		expect(remoteDigest("main", "prod")).toBe(A);
	},
	60_000,
);

driverTest.each(["squash", "rebase", "no-ff"] as const)(
	"repeated prod rollback stays put after a %s landing",
	async (land) => {
		const d = driver(false);
		await d.promote("prod", A);
		mergeProduction(`deploy/prod-${A.slice(7, 19)}`, land);
		await d.promote("prod", B);
		mergeProduction(`deploy/prod-${B.slice(7, 19)}`, land);
		await d.rollback("prod");
		const rollback = `deploy/prod-rollback-${A.slice(7, 19)}`;
		expect(remoteDigest(rollback, "prod")).toBe(A);
		mergeProduction(rollback, land);
		if (land === "no-ff") expect(git("rev-list", "--parents", "-n", "1", "main").split(" ")).toHaveLength(3);
		prs.clear();
		const before = remote("main");
		await d.rollback("prod");
		expect(prs.size).toBe(0);
		expect(remote("main")).toBe(before);
		expect(remoteDigest("main", "prod")).toBe(A);
	},
	60_000,
);

driverTest(
	"plan renders Helm and status verifies live health",
	async () => {
		const d = driver(true, true);
		await expect(d.plan("ci")).rejects.toBeInstanceOf(DeploySetupError);
		expect((await d.infra("preprod")).summary).toContain("preprod: infrastructure applied from infra/terraform/envs/preprod at revision");
		await d.promote("preprod", A);
		const live = { env: "preprod", digest: A, rollout: "complete", healthy: true } as const;
		expect(await d.status("preprod")).toEqual(live);
		expect(await driver(false).status("preprod")).toEqual({ ...live, rollout: "none", healthy: false });

		const savedMeta = process.env.DEPLOY_PREPROD_META_URL;
		const savedContext = process.env.DEPLOY_PREPROD_KUBE_CONTEXT;
		try {
			process.env.DEPLOY_PREPROD_META_URL = "";
			process.env.DEPLOY_PREPROD_KUBE_CONTEXT = "";
			expect(await driver(false).status("preprod")).toEqual({ ...live, rollout: "none", healthy: false });
			process.env.DEPLOY_PREPROD_META_URL = server.url.origin;
			expect(await driver(false).status("preprod")).toEqual(live);
			process.env.DEPLOY_PREPROD_META_URL = "invalid";
			await expect(driver(false).status("preprod")).rejects.toThrow("DEPLOY_PREPROD_META_URL");
		} finally {
			if (savedMeta === undefined) delete process.env.DEPLOY_PREPROD_META_URL;
			else process.env.DEPLOY_PREPROD_META_URL = savedMeta;
			if (savedContext === undefined) delete process.env.DEPLOY_PREPROD_KUBE_CONTEXT;
			else process.env.DEPLOY_PREPROD_KUBE_CONTEXT = savedContext;
		}

		const plan = (await d.plan("preprod")).summary;
		expect(plan).toContain("compared with env/preprod");
		expect(plan).toContain("no chart changes");

		healthy = false;
		expect((await d.status("preprod")).healthy).toBe(false);
		await expect(d.promote("preprod", A)).rejects.toThrow("/readyz returned HTTP 503");
		healthy = true;
		argoRevision = git("rev-parse", "main");
		expect((await d.status("preprod")).rollout).toBe("progressing");
	},
	60_000,
);

driverTest("Kargo manifests target the same branches and values as the driver", () => {
	const read = (name: string): unknown => Bun.YAML.parse(readFileSync(join(repo, "ops/deploy/kargo", name), "utf8"));
	expect(read("warehouse.yaml")).toMatchObject({
		kind: "Warehouse",
		spec: {
			subscriptions: [
				expect.anything(),
				expect.objectContaining({ git: expect.objectContaining({ branch: "main", excludePaths: ["glob:ops/deploy/values/**"] }) }),
			],
		},
	});
	for (const [env, branch] of [
		["preprod", "env/preprod"],
		["prod", "main"],
	]) {
		expect(read(`stage-${env}.yaml`)).toMatchObject({
			kind: "Stage",
			metadata: { name: env },
			spec: {
				promotionTemplate: {
					spec: {
						steps: expect.arrayContaining([
							expect.objectContaining({
								uses: "git-clone",
								config: expect.objectContaining({ checkout: expect.arrayContaining([expect.objectContaining({ branch })]) }),
							}),
							expect.objectContaining({
								uses: "yaml-update",
								config: expect.objectContaining({ path: `./out/ops/deploy/values/${env}.yaml` }),
							}),
						]),
					},
				},
			},
		});
	}
});

driverTest(
	"root deploy command loads actions-argo and plans with real Helm",
	() => {
		const result = Bun.spawnSync([join(repo, "deploy"), "plan", "preprod", "--json", "--root", root, "--pinned-tools"], {
			cwd: tmpdir(),
			env: { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
		});
		expect(result.stderr.toString()).toBe("");
		expect(result.exitCode, result.stdout.toString()).toBe(0);
		const body = JSON.parse(result.stdout.toString());
		expect(body.env).toBe("preprod");
		expect(body.result.summary).toMatch(/preprod: rendered [1-9][0-9]* resources/);
	},
	60_000,
);

driverTest("promotion fails when git identity is missing", async () => {
	git("config", "--unset", "user.name");
	git("config", "--unset", "user.email");
	git("config", "user.useConfigOnly", "true");
	const commands: string[][] = [];
	const d = createDriver(root, {
		async run(command, options = {}) {
			commands.push([...command]);
			if (command[0] === "gh") {
				if (command[1] === "pr" && command[2] === "list") return { code: 0, stdout: "[]", stderr: "" };
				throw new Error("unexpected gh command");
			}
			return runCommand(root, command, {
				...options,
				env: { ...options.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			});
		},
	});
	const before = run(["git", "--git-dir", origin, "show-ref"]);
	for (const env of ["preprod", "prod"]) {
		const promotion = d.promote(env, A);
		await expect(promotion).rejects.toBeInstanceOf(DeploySetupError);
		await expect(promotion).rejects.toThrow("missing git identity");
	}
	expect(commands.some((command) => command[0] === "git" && (command[1] === "commit-tree" || command[1] === "push"))).toBe(false);
	expect(run(["git", "--git-dir", origin, "show-ref"])).toBe(before);
});

driverTest.each([[["delete", "create"]], [["delete"]]])("infra refuses actions %j without applying", async (actions) => {
	mkdirSync(join(root, "infra/terraform/envs/preprod"), { recursive: true });
	const commands: string[] = [];
	const d = createDriver(root, {
		async run(command, options = {}) {
			if (command[0] !== "tofu") return runCommand(root, command, options);
			const action = command[2];
			if (action === undefined) throw new Error("tofu command has no action");
			commands.push(action);
			const stdout =
				action === "show"
					? JSON.stringify({ format_version: "1.0", resource_changes: [{ address: "example.database", change: { actions } }] })
					: "";
			return { code: 0, stdout, stderr: "" };
		},
	});
	const result = d.infra("preprod");
	await expect(result).rejects.toBeInstanceOf(DeployFailureError);
	await expect(result).rejects.toThrow("preprod: refusing to delete or replace infrastructure: example.database");
	expect(commands).toContain("show");
	expect(commands).not.toContain("apply");
});

const revisionFile = (env: "preprod" | "prod") => join(root, "infra/terraform/envs", env, "revision");
const branchFiles = (branch: string) =>
	run(["git", "--git-dir", origin, "diff", "--name-only", "refs/heads/main", `refs/heads/${branch}`])
		.split("\n")
		.filter((line) => line !== "");

function commitRevision(env: "preprod" | "prod", value: string) {
	writeFileSync(revisionFile(env), value);
	git("commit", "-qam", `change ${env} revision`);
	git("push", "-q", "origin", "main");
}

driverTest(
	"prod promotion opens an infra-only pull request while prod revision lags preprod",
	async () => {
		const d = driver(false);
		const lagging = git("rev-parse", "HEAD");
		commitRevision("preprod", `${lagging}\n`);
		const result = await d.promote("prod", A);
		const branch = `deploy/prod-infra-${lagging.slice(0, 12)}`;
		expect(result.summary).toContain(`lags preprod revision ${lagging}`);
		expect(result.summary).toContain("before the app promotion");
		expect(branchFiles(branch)).toEqual(["infra/terraform/envs/prod/revision"]);
		expect(run(["git", "--git-dir", origin, "show", `refs/heads/${branch}:infra/terraform/envs/prod/revision`])).toBe(lagging);
		expect(remoteDigest(branch, "prod")).toBe(`sha256:${"0".repeat(64)}`);
		await d.promote("prod", A);
		expect(prs.size).toBe(1);
		expect([...prs.keys()]).toEqual([branch]);

		mergeProduction(branch);
		prs.clear();
		const app = await d.promote("prod", A);
		const appBranch = `deploy/prod-${A.slice(7, 19)}`;
		expect(app.summary).toContain(appBranch);
		expect(remoteDigest(appBranch, "prod")).toBe(A);
		expect(branchFiles(appBranch)).toEqual(["ops/deploy/values/prod.yaml"]);
	},
	60_000,
);

driverTest.each([
	["empty", ""],
	["short", "964fa3d\n"],
	["uppercase", "964FA3D7DB5CF2BC8A62461D1CF2ABD5514A524F\n"],
	["trailing text", "964fa3d7db5cf2bc8a62461d1cf2abd5514a524f extra\n"],
])(
	"prod promotion rejects a %s revision file",
	async (_name, value) => {
		commitRevision("prod", value);
		const promotion = driver(false).promote("prod", A);
		await expect(promotion).rejects.toBeInstanceOf(DeploySetupError);
		await expect(promotion).rejects.toThrow("infra/terraform/envs/prod/revision");
		expect(prs.size).toBe(0);
	},
	60_000,
);

driverTest(
	"prod promotion fails when only one environment pins a revision",
	async () => {
		rmSync(revisionFile("prod"));
		git("commit", "-qam", "drop prod revision");
		git("push", "-q", "origin", "main");
		const promotion = driver(false).promote("prod", A);
		await expect(promotion).rejects.toBeInstanceOf(DeploySetupError);
		await expect(promotion).rejects.toThrow("missing infra/terraform/envs/prod/revision on main");
	},
	60_000,
);

driverTest(
	"infra rejects a missing, invalid, or unknown revision",
	async () => {
		const d = driver(false);
		rmSync(revisionFile("preprod"));
		await expect(d.infra("preprod")).rejects.toThrow("missing infra/terraform/envs/preprod/revision");
		writeFileSync(revisionFile("preprod"), "not-a-sha\n");
		await expect(d.infra("preprod")).rejects.toThrow("expected a 40-character lowercase hex commit SHA");
		writeFileSync(revisionFile("preprod"), `${"f".repeat(40)}\n`);
		await expect(d.infra("preprod")).rejects.toThrow("is not a commit in this repository");
		rmSync(join(root, "infra/terraform/envs/preprod"), { recursive: true, force: true });
		await expect(d.infra("preprod")).rejects.toThrow("missing infrastructure directory");
	},
	60_000,
);
