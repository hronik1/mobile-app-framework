import { mkdirSync, rmSync } from "node:fs";
import { Stack } from "./compose";
import { SetupError } from "./errors";
import { type JunitCounts, parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import { run } from "./proc";

async function must(cmd: string[], cwd: string, log: string): Promise<void> {
	const result = await run(cmd, { cwd, log });
	if (result.code !== 0) throw new SetupError(`${cmd.join(" ")} failed, see ${log}`);
}

export async function installWorkspace(ctx: LayerContext): Promise<void> {
	await must(["bun", "install", "--frozen-lockfile"], ctx.root, ctx.log);
}

export async function playwright(ctx: LayerContext, layer: string, args: string[]): Promise<JunitCounts> {
	const frontend = `${ctx.root}/frontend`;
	await installWorkspace(ctx);
	await must(["bunx", "playwright", "install", "chromium"], frontend, ctx.log);
	const out = `${ctx.root}/verify-out`;
	const junit = `${out}/${layer}-junit.xml`;
	mkdirSync(out, { recursive: true });
	rmSync(junit, { force: true });
	const stack = new Stack(ctx.root, layer, ctx.log);
	stack.env.VERIFY_FASTAPI_ENV = "development";
	try {
		await stack.up(["backend", "mailpit"]);
		const address = async (service: string, port: string) =>
			`http://${(await stack.must(["port", service, port], `find the ${service} port`)).out.trim()}`;
		const superuser = stack.env.FIRST_SUPERUSER;
		const superuserPassword = stack.env.FIRST_SUPERUSER_PASSWORD;
		if (!superuser || !superuserPassword) throw new SetupError(".env.example has no FIRST_SUPERUSER or FIRST_SUPERUSER_PASSWORD");
		const api = await address("backend", "8000");
		const tests = await run(["bunx", "playwright", "test", "--reporter=line,junit", `--output=${out}/${layer}-results`, ...args], {
			cwd: frontend,
			log: ctx.log,
			env: {
				PLAYWRIGHT_BASE_URL: api,
				PLAYWRIGHT_JUNIT_OUTPUT_FILE: junit,
				VITE_API_URL: api,
				MAILPIT_HOST: await address("mailpit", "8025"),
				FIRST_SUPERUSER: superuser,
				FIRST_SUPERUSER_PASSWORD: superuserPassword,
			},
		});
		const file = Bun.file(junit);
		const counts = (await file.exists()) ? parseJunit(await file.text()) : { total: 0, passed: 0, skipped: 0, failures: [] };
		if (counts.failures.length === 0 && (tests.code !== 0 || counts.total === 0)) {
			counts.failures.push(`playwright exited ${tests.code}, see ${ctx.log}`);
		}
		return counts;
	} finally {
		await stack.down();
	}
}
