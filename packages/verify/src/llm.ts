import { rmSync } from "node:fs";
import { SetupError } from "./errors";
import { parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import { findServerBinary, serverBinary } from "./llama-cpp-host";
import { resolveModel, SMOKE_MODEL_ID } from "./model-cache";
import { run } from "./proc";
import type { Outcome } from "./result";

type Counts = { total: number; passed: number; failures: string[] };

const TESTS = ["tests/unit/llm.test.ts", "tests/unit/llama-rn.test.ts", "tests/unit/assistant.test.tsx"];

async function bunTests(ctx: LayerContext, label: string, cwd: string, cmd: string[], junit: string): Promise<Counts> {
	rmSync(junit, { force: true });
	const tests = await run([...cmd, "--reporter=junit", `--reporter-outfile=${junit}`], { cwd, log: ctx.log, env: { MAF_LLM_REAL: "1" } });
	const file = Bun.file(junit);
	if (!(await file.exists())) {
		return {
			total: 1,
			passed: 0,
			failures: [`${label} did not run (exit ${tests.code}), see ${ctx.log}`],
		};
	}
	const counts = parseJunit(await file.text());
	if (tests.code !== 0 && counts.failures.length === 0) counts.failures.push(`${label} exited ${tests.code}, see ${ctx.log}`);
	return counts;
}

async function mobileTests(ctx: LayerContext): Promise<Counts> {
	return bunTests(
		ctx,
		"mobile LLM tests",
		`${ctx.root}/mobile`,
		["bun", "test", "--preload", "./tests/native.ts", ...TESTS],
		`${ctx.root}/verify-out/llm-junit.xml`,
	);
}

async function realSmoke(ctx: LayerContext): Promise<Counts> {
	if (findServerBinary() === null) {
		throw new SetupError(
			`${serverBinary()} not found. Install a llama.cpp release build (llama.rn 0.13.1 bundles llama.cpp b13679) and put llama-server on PATH, or set LLAMA_SERVER_BIN`,
		);
	}
	await resolveModel(SMOKE_MODEL_ID);
	return bunTests(
		ctx,
		"real LlamaCppHostLLM contract",
		`${ctx.root}/packages/verify`,
		["bun", "test", "./src/llm-real.smoke.test.ts"],
		`${ctx.root}/verify-out/llm-real-junit.xml`,
	);
}

async function check(ctx: LayerContext, name: string, cmd: string[]): Promise<Counts> {
	const result = await run(cmd, { cwd: `${ctx.root}/mobile`, log: ctx.log });
	if (result.code === 0) return { total: 1, passed: 1, failures: [] };
	return {
		total: 1,
		passed: 0,
		failures: [`${name} failed (exit ${result.code}), see ${ctx.log}`],
	};
}

export async function llm(ctx: LayerContext): Promise<Outcome> {
	const install = await check(ctx, "bun install --frozen-lockfile in mobile", ["bun", "install", "--frozen-lockfile"]);
	if (install.failures.length > 0) return { kind: "fail", passed: 0, total: 1, failures: install.failures };
	const real: Counts[] = [];
	if (ctx.real) {
		real.push(await realSmoke(ctx));
	}
	const results = [
		...real,
		await mobileTests(ctx),
		await check(ctx, "tsc --noEmit in mobile", ["bun", "run", "typecheck"]),
		await check(ctx, "biome check in mobile", ["bun", "run", "lint"]),
	];
	const failures = results.flatMap((result) => result.failures);
	const total = results.reduce((sum, result) => sum + result.total, 0);
	const passed = results.reduce((sum, result) => sum + result.passed, 0);
	if (failures.length > 0) return { kind: "fail", passed, total, failures };
	return { kind: "pass", passed, total, unit: "checks" };
}
