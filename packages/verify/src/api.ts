import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { Stack } from "./compose";
import { SetupError } from "./errors";
import { parseJunit } from "./junit";
import { run } from "./proc";
import type { Outcome } from "./result";
import type { LayerContext } from "./layers";

/** The checks in ops/verify/api drive the generated client against a live compose stack. */
export async function api(ctx: LayerContext): Promise<Outcome> {
	if (!existsSync(`${ctx.root}/node_modules/axios`)) {
		const install = await run(["bun", "install", "--frozen-lockfile"], { cwd: ctx.root, log: ctx.log });
		if (install.code !== 0) throw new SetupError(`bun install failed, see ${ctx.log}`);
	}
	const out = `${ctx.root}/verify-out`;
	const stack = new Stack(ctx.root, "api", ctx.log);
	const junit = `${out}/api-${stack.project}-junit.xml`;
	mkdirSync(out, { recursive: true });
	rmSync(junit, { force: true });
	try {
		await stack.up(["backend", "mailpit"]);
		const port = (await stack.must(["port", "backend", "8000"], "find the API port")).out.trim();
		const checks = await run(
			["bun", "test", "ops/verify/api", "--reporter=junit", `--reporter-outfile=${junit}`],
			{
				cwd: ctx.root,
				log: ctx.log,
				env: {
					API_URL: `http://${port}`,
					FIRST_SUPERUSER: stack.env.FIRST_SUPERUSER ?? "",
					FIRST_SUPERUSER_PASSWORD: stack.env.FIRST_SUPERUSER_PASSWORD ?? "",
				},
			},
		);
		const file = Bun.file(junit);
		if (!(await file.exists())) {
			return { kind: "fail", passed: 0, total: 0, failures: [`bun test exited ${checks.code}, see ${ctx.log}`] };
		}
		const counts = parseJunit(await file.text());
		if (counts.failures.length > 0 || checks.code !== 0) {
			const failures = counts.failures.length > 0 ? counts.failures : [`bun test exited ${checks.code}, see ${ctx.log}`];
			return { kind: "fail", passed: counts.passed, total: counts.total, failures };
		}
		return { kind: "pass", passed: counts.passed, total: counts.total, unit: "checks" };
	} finally {
		if (existsSync(junit)) copyFileSync(junit, `${out}/api-junit.xml`);
		rmSync(junit, { force: true });
		await stack.down();
	}
}
