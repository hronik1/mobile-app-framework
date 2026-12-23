import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { Stack } from "./compose";
import { parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import type { Outcome } from "./result";

const COVERAGE_GATE_MISSED = /Required test coverage of \d+% not reached/;

/** ruff, then pytest with xdist inside the backend image, against a private Postgres. */
export async function backend(ctx: LayerContext): Promise<Outcome> {
	const out = `${ctx.root}/verify-out`;
	const stack = new Stack(ctx.root, "backend", ctx.log);
	const junit = `${out}/backend-${stack.project}-junit.xml`;
	mkdirSync(out, { recursive: true });
	rmSync(junit, { force: true });
	try {
		await stack.up(["db", "mailpit"]);
		const uid = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
		const tests = await stack.compose([
			"run",
			"--rm",
			"--no-deps",
			"--user",
			uid,
			// The image already holds the app code. Tests are not in the image.
			"-v",
			`${ctx.root}/backend/tests:/app/backend/tests:ro`,
			"-v",
			`${out}:/out`,
			"-e",
			`JUNIT_XML=/out/backend-${stack.project}-junit.xml`,
			"-e",
			"COVERAGE_FILE=/tmp/.coverage",
			"-e",
			"PYTHONDONTWRITEBYTECODE=1",
			"-e",
			"RUFF_NO_CACHE=true",
			"backend",
			"bash",
			"scripts/test.sh",
			...ctx.passthrough,
		]);
		const file = Bun.file(junit);
		if (!(await file.exists())) {
			return { kind: "fail", passed: 0, total: 0, failures: [`ruff or pytest startup failed, see ${ctx.log}`] };
		}
		const counts = parseJunit(await file.text());
		if (counts.failures.length > 0) {
			return { kind: "fail", passed: counts.passed, total: counts.total, failures: counts.failures };
		}
		if (tests.code !== 0) {
			const reason = COVERAGE_GATE_MISSED.test(tests.out) ? "coverage below the 90% gate" : `pytest exited ${tests.code}`;
			return { kind: "fail", passed: counts.passed, total: counts.total, failures: [`${reason}, see ${ctx.log}`] };
		}
		return { kind: "pass", passed: counts.passed, total: counts.total, unit: "tests" };
	} finally {
		if (existsSync(junit)) copyFileSync(junit, `${out}/backend-junit.xml`);
		rmSync(junit, { force: true });
		await stack.down();
	}
}
