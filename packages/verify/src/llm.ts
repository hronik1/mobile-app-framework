import { rmSync } from "node:fs";
import { parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import { run } from "./proc";
import type { Outcome } from "./result";

type Counts = { total: number; passed: number; failures: string[] };

const TESTS = ["tests/unit/llm.test.ts", "tests/unit/llama-rn.test.ts", "tests/unit/assistant.test.tsx"];

async function mobileTests(ctx: LayerContext): Promise<Counts> {
	const junit = `${ctx.root}/verify-out/llm-junit.xml`;
	rmSync(junit, { force: true });
	const tests = await run(["bun", "test", "--preload", "./tests/native.ts", ...TESTS, "--reporter=junit", `--reporter-outfile=${junit}`], {
		cwd: `${ctx.root}/mobile`,
		log: ctx.log,
	});
	const file = Bun.file(junit);
	if (!(await file.exists())) {
		return {
			total: 1,
			passed: 0,
			failures: [`mobile LLM tests did not run (exit ${tests.code}), see ${ctx.log}`],
		};
	}
	const counts = parseJunit(await file.text());
	if (tests.code !== 0 && counts.failures.length === 0) counts.failures.push(`mobile LLM tests exited ${tests.code}, see ${ctx.log}`);
	return counts;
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
	if (ctx.real) {
		return {
			kind: "setup",
			reason: "--real needs LlamaCppHostLLM, which arrives in PR 14",
		};
	}
	const install = await check(ctx, "bun install --frozen-lockfile in mobile", ["bun", "install", "--frozen-lockfile"]);
	if (install.failures.length > 0) return { kind: "fail", passed: 0, total: 1, failures: install.failures };
	const results = [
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
