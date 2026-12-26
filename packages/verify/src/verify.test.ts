import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Stack } from "./compose";
import { type Features, loadFeatures, parseFeatures } from "./config";
import { SetupError } from "./errors";
import { parseJunit } from "./junit";
import { plan } from "./layers";
import { parseChecks } from "./migrations";
import { exitCode, formatSummary, type LayerResult, type Outcome } from "./result";
import { checkWorkersAfter, checkWorkersBefore, parseWorkerInspect } from "./workers";

const ROOT = resolve(import.meta.dir, "../../..");
const FEATURES: Features = {
	async: "outbox",
	web: true,
	search: "none",
	cache: "in-process",
	flags: "flagd",
	observability: "otlp",
	llm: "llama.rn",
	push: "expo",
	realtime: "postgres",
	deploy_driver: "actions-argo",
};
const PLENTY_MB = 64 * 1024;

function result(outcome: Outcome): LayerResult {
	return { layer: "x", outcome, seconds: 0 };
}
const pass: Outcome = { kind: "pass", passed: 1, total: 1, unit: "tests" };
const fail: Outcome = { kind: "fail", passed: 0, total: 1, failures: ["t: boom"] };
const setup: Outcome = { kind: "setup", reason: "no docker" };
const requiredSkip: Outcome = { kind: "skip", reason: "needs RAM", required: true };
const featureOff: Outcome = { kind: "skip", reason: "feature off", required: false };

async function verify(...args: string[]) {
	const proc = Bun.spawn([`${ROOT}/verify`, ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
	const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
	return { code: await proc.exited, out };
}

describe("exit codes", () => {
	test("setup errors win over failures", () => {
		expect(exitCode([result(fail), result(setup)], false)).toBe(2);
	});
	test("a failure exits 1", () => {
		expect(exitCode([result(pass), result(fail)], false)).toBe(1);
	});
	test("a skipped required layer is never a pass", () => {
		expect(exitCode([result(pass), result(requiredSkip)], false)).toBe(1);
		expect(exitCode([result(pass), result(requiredSkip)], true)).toBe(0);
	});
	test("a layer of a disabled feature does not change the exit code", () => {
		expect(exitCode([result(pass), result(featureOff)], false)).toBe(0);
	});
	test("an eval regression exits 3", () => {
		expect(exitCode([result(pass), result({ kind: "regression", detail: "f1 dropped" })], false)).toBe(3);
	});
});

describe("plan", () => {
	test("migrations and async are built", () => {
		expect(plan("migrations", FEATURES, PLENTY_MB).kind).toBe("run");
		expect(plan("async", FEATURES, PLENTY_MB).kind).toBe("run");
	});
	test("a layer that is not built yet is a setup error that names its PR", () => {
		expect(plan("push", FEATURES, PLENTY_MB)).toEqual({
			kind: "done",
			outcome: { kind: "setup", reason: "not built yet (PR 25)" },
		});
	});
	test("a disabled feature skips its layer without making it required", () => {
		expect(plan("search", FEATURES, PLENTY_MB)).toEqual({
			kind: "done",
			outcome: { kind: "skip", reason: "feature search off", required: false },
		});
	});
	test("a box without enough memory skips a built layer as required", () => {
		const decision = plan("backend", FEATURES, 512);
		expect(decision.kind === "done" && decision.outcome).toMatchObject({ kind: "skip", required: true });
	});
	test("a built layer runs when the box can run it", () => {
		expect(plan("backend", FEATURES, PLENTY_MB).kind).toBe("run");
	});
});

describe("framework.yml", () => {
	test("accepts the documented defaults", () => {
		expect(parseFeatures({ features: FEATURES })).toEqual(FEATURES);
	});
	test("rejects an unknown choice", () => {
		expect(() => parseFeatures({ features: { ...FEATURES, push: "sms" } })).toThrow(SetupError);
	});
	test("rejects an unknown feature", () => {
		expect(() => parseFeatures({ features: { ...FEATURES, video: true } })).toThrow(SetupError);
	});
});

describe("junit", () => {
	test("counts passes, failures, and skips", () => {
		const xml = `<testsuite><testcase classname="a" name="ok"/><testcase classname="t.mod" name="bad"><failure message="assert 1 == 2&#10;more">x</failure></testcase><testcase name="later"><skipped/></testcase></testsuite>`;
		expect(parseJunit(xml)).toEqual({ total: 3, passed: 1, skipped: 1, failures: ["t.mod.bad: assert 1 == 2"] });
	});
});

describe("./verify", () => {
	test("exits 2 for a layer that is not built yet", async () => {
		const { code, out } = await verify("scaffold");
		expect(code).toBe(2);
		expect(out).toContain("not built yet (PR 16)");
	});
	test("exits 2 with usage for an unknown layer", async () => {
		const { code, out } = await verify("bogus");
		expect(code).toBe(2);
		expect(out).toContain("usage: ./verify");
	});
	test("prints SKIP for a disabled feature and exits 0", async () => {
		const { code, out } = await verify("search");
		expect(code).toBe(0);
		expect(out).toMatch(/verify search\s+SKIP\s+feature search off/);
	});
	test("writes a JSON result with --json", async () => {
		const { code } = await verify("search", "--json");
		expect(code).toBe(0);
		const json = await Bun.file(`${ROOT}/verify-out/search.json`).json();
		expect(json.outcome).toEqual({ kind: "skip", reason: "feature search off", required: false });
	});
});

describe("regressions from review", () => {
	test("doctor fails with exit 2 when the Docker daemon is unreachable", async () => {
		const proc = Bun.spawn([ROOT + "/verify", "doctor"], {
			cwd: ROOT,
			env: { ...process.env, DOCKER_HOST: "tcp://127.0.0.1:1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
		expect(await proc.exited).toBe(2);
		expect(out).toMatch(/ERR\s+docker/);
	});

	test("a malformed framework.yml is a setup error with exit 2", async () => {
		const dir = mkdtempSync(join(tmpdir(), "verify-config-"));
		writeFileSync(join(dir, "framework.yml"), "features: [unclosed\n");
		try {
			await expect(loadFeatures(dir)).rejects.toThrow(SetupError);
			await expect(loadFeatures(dir)).rejects.toThrow(/framework\.yml:/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	for (const arg of ["--junitxml=/tmp/alt.xml", "--junitxml", "--junit-xml=/tmp/alt.xml", "--junit-xml"]) {
		test("rejects passthrough " + arg + " with exit 2", async () => {
			const extra = arg.includes("=") ? [arg] : [arg, "/tmp/alt.xml"];
			const { code, out } = await verify("backend", "--", ...extra);
			expect(code).toBe(2);
			expect(out).toContain("cannot be passed through");
		});
	}

	test("two stacks for the same layer in one checkout get different compose projects", () => {
		const a = new Stack(ROOT, "backend", "/dev/null");
		const b = new Stack(ROOT, "backend", "/dev/null");
		expect(a.project).not.toBe(b.project);
		expect(a.project).toMatch(/^verify-[0-9a-f]{8}-backend-[0-9a-f]{6}$/);
		expect(a.env.VERIFY_BACKEND_IMAGE).toBe(b.env.VERIFY_BACKEND_IMAGE);
	});

	test("a multi-layer summary keeps a space before the status", () => {
		const summary = formatSummary("backend api", [result(pass), result(pass)], false, "abc1234");
		expect(summary).toContain("verify backend api PASS");
	});
});

describe("parseChecks", () => {
	test("reads ok and FAIL lines and keeps the detail of a failure", () => {
		const output = ["ok   upgrade from empty", "FAIL squawk", "     warning: require-concurrent-index-creation", "ok   oasdiff"].join("\n");
		expect(parseChecks(output)).toEqual([
			{ name: "upgrade from empty", ok: true, detail: "" },
			{ name: "squawk", ok: false, detail: "warning: require-concurrent-index-creation" },
			{ name: "oasdiff", ok: true, detail: "" },
		]);
	});
});

describe("compose worker health", () => {
	const a = "a".repeat(64);
	const b = "b".repeat(64);
	const c = "c".repeat(64);
	const t0 = "2026-12-24T08:00:00.000000000Z";
	const line = (id: string, running = "true", restarts = 0, startedAt = t0) => `${id} ${running} ${restarts} ${startedAt}`;
	const before = parseWorkerInspect(`${line(a)}\n${line(b)}\n`);

	test("parses docker inspect lines", () => {
		expect(before).toEqual([
			{ id: a, running: true, restarts: 0, startedAt: t0 },
			{ id: b, running: true, restarts: 0, startedAt: t0 },
		]);
	});
	test("healthy replicas pass before and after pytest", () => {
		expect(checkWorkersBefore(before)).toEqual([]);
		expect(checkWorkersAfter(before, before)).toEqual([]);
	});
	test("catches a missing replica", () => {
		const one = parseWorkerInspect(line(a));
		expect(checkWorkersBefore(one).join("\n")).toContain("expected 2 containers, found 1");
		expect(checkWorkersAfter(before, one).join("\n")).toContain(`${b.slice(0, 12)}: gone or replaced`);
	});
	test("catches a stopped replica", () => {
		const stopped = parseWorkerInspect(`${line(a)}\n${line(b, "false")}\n`);
		expect(checkWorkersAfter(before, stopped).join("\n")).toContain(`${b.slice(0, 12)} after pytest: not running`);
	});
	test("catches a restarted replica", () => {
		const restarted = parseWorkerInspect(`${line(a)}\n${line(b, "true", 1)}\n`);
		expect(checkWorkersAfter(before, restarted).join("\n")).toContain("RestartCount 1, expected 0");
		expect(checkWorkersBefore(restarted).join("\n")).toContain("RestartCount 1, expected 0");
	});
	test("catches a changed StartedAt", () => {
		const later = parseWorkerInspect(`${line(a)}\n${line(b, "true", 0, "2026-12-24T08:05:00.000000000Z")}\n`);
		expect(checkWorkersAfter(before, later).join("\n")).toContain("StartedAt changed");
	});
	test("catches a replaced container id", () => {
		const replaced = parseWorkerInspect(`${line(a)}\n${line(c)}\n`);
		const found = checkWorkersAfter(before, replaced).join("\n");
		expect(found).toContain(`${b.slice(0, 12)}: gone or replaced`);
		expect(found).toContain(`${c.slice(0, 12)}: new container appeared`);
	});
});
