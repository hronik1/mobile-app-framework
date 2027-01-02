import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runDeployCli } from "./cli";
import { createDriver } from "./fixtures/driver";
import { loadDeployDriver } from "./loader";

const repo = resolve(import.meta.dir, "../../..");
const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;
let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "maf-deploy-"));
	configure("actions-argo");
	symlinkSync(join(repo, "packages"), join(root, "packages"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function configure(driver: string) {
	writeFileSync(join(root, "framework.yml"), JSON.stringify({ features: { deploy_driver: driver } }));
}

function install(name = "actions-argo") {
	const dir = join(root, "ops/deploy/drivers", name);
	mkdirSync(dir, { recursive: true });
	copyFileSync(join(import.meta.dir, "fixtures/driver.ts"), join(dir, "index.ts"));
}

function deploy(...args: string[]) {
	const result = Bun.spawnSync([join(repo, "deploy"), ...args, "--root", root], { cwd: tmpdir() });
	return { code: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

test("help exits successfully without a driver", () => {
	const result = Bun.spawnSync([join(repo, "deploy"), "--help"]);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("usage: ./deploy");
});

test("missing driver is a setup error", () => {
	const result = deploy("status", "preprod", "--json");
	expect(result.code).toBe(2);
	const body = JSON.parse(result.out);
	expect(body.error.exitCode).toBe(2);
	expect(body.error.message).toContain("no deploy driver installed");
	expect(body.error.message).toContain("actions-argo");
});

test("invalid input exits with 2 before loading a driver", () => {
	const tag = deploy("promote", "preprod", "myapp:latest");
	expect(tag.code).toBe(2);
	expect(tag.err).toContain("invalid digest");
	const invalid = [[], ["deploy", "preprod"], ["status"], ["status", ""], ["status", "../preprod"], ["status", "preprod", "extra"]];
	invalid.push(["promote", "preprod", ""], ["promote", "preprod", "sha256:abc"], ["promote", "preprod", `@${A}`], ["--unknown"]);
	for (const args of invalid) {
		expect(deploy(...args).code).toBe(2);
	}
});

test("runs the full deployment cycle through the executable", () => {
	install();
	expect(deploy("plan", "preprod")).toEqual({ code: 0, out: "plan for preprod", err: "" });
	expect(deploy("infra", "preprod").code).toBe(0);
	const empty = deploy("rollback", "preprod", "--json");
	expect(empty.code).toBe(1);
	expect(JSON.parse(empty.out).error.message).toContain("no previous release");
	expect(deploy("promote", "preprod", `myapp@${A}`).code).toBe(0);
	expect(deploy("promote", "preprod", A).code).toBe(0);
	expect(deploy("promote", "preprod", B).code).toBe(0);
	const status = deploy("status", "preprod", "--json");
	expect(status.code).toBe(0);
	const result = { env: "preprod", digest: B, rollout: "complete", healthy: true };
	expect(JSON.parse(status.out)).toEqual({ command: "status", env: "preprod", result });
	expect(deploy("rollback", "preprod").code).toBe(0);
	expect(deploy("status", "preprod")).toEqual({ code: 0, out: `preprod: ${A}; rollout complete; healthy`, err: "" });
	const crash = deploy("status", "broken");
	expect(crash.code).toBe(1);
	expect(crash.err).toContain("driver crashed");
});

test("driver and framework configuration must agree", async () => {
	install();
	configure("octopus");
	await expect(loadDeployDriver(root)).rejects.toThrow('does not match framework.yml features.deploy_driver "octopus"');
	install("octopus");
	expect(deploy("status", "preprod").err).toContain("expected one deploy driver, found 2");
	rmSync(join(root, "ops/deploy/drivers/octopus"), { recursive: true });
	writeFileSync(join(root, "framework.yml"), "features: {}");
	expect(deploy("plan", "preprod")).toMatchObject({ code: 2 });
	await expect(loadDeployDriver(root)).rejects.toThrow("features.deploy_driver");
	rmSync(join(root, "framework.yml"));
	expect(deploy("plan", "preprod").code).toBe(2);
	await expect(loadDeployDriver(root)).rejects.toThrow("framework.yml");
});

test("incomplete driver modules fail to load", async () => {
	install();
	writeFileSync(join(root, "ops/deploy/drivers/actions-argo/index.ts"), "export function createDriver() { return {}; }");
	await expect(loadDeployDriver(root)).rejects.toThrow("createDriver must return a driver");
});

test("in-process CLI reports malformed driver output as a failure", async () => {
	const driver = createDriver(root);
	const errors: string[] = [];
	const code = await runDeployCli(["status", "preprod"], {
		repoRoot: root,
		stdout: () => {},
		stderr: (text) => errors.push(text),
		loadDriver: async () => ({
			...driver,
			async status(env) {
				return { env, digest: null, rollout: "none", healthy: true };
			},
		}),
	});
	expect(code).toBe(1);
	expect(errors.join("\n")).toContain("has no digest");
});

test("pinned tools precede PATH and are used for Helm rendering", async () => {
	const saved = process.env.PATH;
	let observed: string | undefined;
	try {
		process.env.PATH = "/nonexistent-deploy-tools";
		const code = await runDeployCli(["plan", "preprod", "--pinned-tools"], {
			repoRoot: root,
			stdout: () => {},
			stderr: () => {},
			loadDriver: async () => {
				observed = process.env.PATH;
				return createDriver(root);
			},
		});
		expect(code).toBe(0);
		expect(observed?.startsWith(join(repo, "verify-out/tools"))).toBe(true);
		if (existsSync(join(repo, "ops/deploy/drivers/actions-argo/index.ts"))) {
			const result = Bun.spawnSync([join(repo, "deploy"), "plan", "preprod", "--pinned-tools"], {
				cwd: repo,
				env: { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
			});
			expect(result.stderr.toString()).toBe("");
			expect(result.exitCode).toBe(0);
			expect(result.stdout.toString()).toMatch(/preprod: rendered [1-9][0-9]* resources/);
		}
	} finally {
		if (saved === undefined) delete process.env.PATH;
		else process.env.PATH = saved;
	}
}, 60_000);
