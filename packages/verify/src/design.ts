import { rmSync } from "node:fs";
import { OUTPUTS, staleOutputs } from "../../tokens/src/generate";
import { SetupError } from "./errors";
import { parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import { run } from "./proc";
import type { Outcome } from "./result";
import { installWorkspace, playwright } from "./web-stack";

async function tokenTests(ctx: LayerContext): Promise<{ total: number; passed: number; failures: string[] }> {
	const junit = `${ctx.root}/verify-out/design-tokens-junit.xml`;
	rmSync(junit, { force: true });
	const tests = await run(["bun", "test", "src", "--reporter=junit", `--reporter-outfile=${junit}`], {
		cwd: `${ctx.root}/packages/tokens`,
		log: ctx.log,
	});
	const file = Bun.file(junit);
	if (!(await file.exists())) throw new SetupError(`token tests did not run, see ${ctx.log}`);
	const counts = parseJunit(await file.text());
	if (tests.code !== 0 && counts.failures.length === 0) counts.failures.push(`token tests exited ${tests.code}, see ${ctx.log}`);
	return counts;
}

export async function design(ctx: LayerContext): Promise<Outcome> {
	const stale = await staleOutputs(ctx.root);
	const tokens = await tokenTests(ctx);
	await installWorkspace(ctx);
	const { checkMobile } = await import("./mobile-a11y");
	const mobile = await checkMobile(ctx.root);
	const web = ctx.features.web ? await playwright(ctx, "design", ["tests/a11y.spec.ts"]) : { total: 0, passed: 0, failures: [] };

	const failures = [...stale.map((path) => `${path} is stale`), ...tokens.failures, ...mobile.violations, ...web.failures];
	const total = OUTPUTS.length + tokens.total + 1 + web.total;
	const passed = OUTPUTS.length - stale.length + tokens.passed + (mobile.violations.length === 0 ? 1 : 0) + web.passed;
	if (failures.length > 0) return { kind: "fail", passed, total, failures };
	return { kind: "pass", passed, total, unit: "checks" };
}
