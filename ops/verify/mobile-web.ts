import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { Stack } from "../../packages/verify/src/compose";
import { run } from "../../packages/verify/src/proc";

const root = resolve(import.meta.dir, "../..");
const mobile = `${root}/mobile`;
const out = `${root}/verify-out`;
const log = `${out}/mobile-web.log`;
mkdirSync(out, { recursive: true });
rmSync(log, { force: true });

async function step(name: string, cmd: string[], env: Record<string, string>): Promise<boolean> {
	const result = await run(cmd, { cwd: mobile, env, log });
	console.log(`mobile-web  ${result.code === 0 ? "PASS" : "FAIL"}  ${name}`);
	if (result.code !== 0) console.log(result.out.slice(-4000));
	return result.code === 0;
}

const stack = new Stack(root, "mobile-web", log);
let passed = false;
try {
	await stack.up(["backend", "mailpit"]);
	const port = (await stack.must(["port", "backend", "8000"], "find the API port")).out.trim();
	const env = {
		API_URL: `http://${port}`,
		EXPO_PUBLIC_API_URL: `http://${port}`,
		FIRST_SUPERUSER: stack.env.FIRST_SUPERUSER ?? "",
		FIRST_SUPERUSER_PASSWORD: stack.env.FIRST_SUPERUSER_PASSWORD ?? "",
		SCREENSHOT_PATH: process.env.SCREENSHOT_PATH ?? `${out}/mobile-web-login.png`,
	};
	passed =
		(await step("live API tests", ["bun", "run", "test:live"], env)) &&
		(await step("expo export --platform web", ["bun", "run", "export:web"], env)) &&
		(await step("playwright login and upgrade", ["bunx", "playwright", "test"], env));
} finally {
	await stack.down();
}
process.exit(passed ? 0 : 1);
