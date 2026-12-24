import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { Stack } from "./compose";
import { parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import type { Outcome } from "./result";
import { checkWorkersAfter, checkWorkersBefore, inspectWorkers } from "./workers";

/**
 * Outbox behavior tests (backend/tests/outbox) against a private Postgres, with
 * the compose `worker` service running two replicas beside them.
 * See docs/rfcs/0001/d-verification-and-ci.md, layer `async`.
 */
export async function asyncLayer(ctx: LayerContext): Promise<Outcome> {
	const testDbEnv = `${ctx.root}/verify-out/async-test-db.env`;
	const out = `${ctx.root}/verify-out`;
	const stack = new Stack(ctx.root, "async", ctx.log);
	const junit = `${out}/async-${stack.project}-junit.xml`;
	mkdirSync(out, { recursive: true });
	rmSync(junit, { force: true });
	try {
		await stack.up(["db", "worker"]);
		await stack.must(["up", "-d", "--no-recreate", "--scale", "worker=2", "worker"], "scale worker to 2");
		const workersBefore = await inspectWorkers((args) => stack.compose(args));
		const beforeProblems = checkWorkersBefore(workersBefore);
		const names = ["POSTGRES_PASSWORD", "APP_MIGRATOR_PASSWORD", "APP_RUNTIME_PASSWORD"];
		await Bun.write(testDbEnv, names.map((n) => [n, stack.env[n] ?? ""].join("=")).join(String.fromCharCode(10)), { mode: 0o644 });
		const uid = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
		const tests = await stack.compose([
			"run",
			"--rm",
			"--no-deps",
			"--user",
			uid,
			"-v",
			`${ctx.root}/backend/tests:/app/backend/tests:ro`,
			"-v",
			`${testDbEnv}:/app/.verify-test-db.env:ro`,
			"-v",
			`${out}:/out`,
			"-e",
			"COVERAGE_FILE=/tmp/.coverage",
			"-e",
			"PYTHONDONTWRITEBYTECODE=1",
			"backend",
			"pytest",
			"-p",
			"no:cacheprovider",
			`--junitxml=/out/async-${stack.project}-junit.xml`,
			"tests/outbox",
			...ctx.passthrough,
		]);
		const file = Bun.file(junit);
		if (!(await file.exists())) {
			return { kind: "fail", passed: 0, total: 0, failures: [`pytest startup failed, see ${ctx.log}`] };
		}
		const counts = parseJunit(await file.text());
		const workerProblems = [...beforeProblems, ...checkWorkersAfter(workersBefore, await inspectWorkers((args) => stack.compose(args)))];
		const total = counts.total + 1;
		if (counts.failures.length > 0 || workerProblems.length > 0) {
			return {
				kind: "fail",
				passed: counts.passed + (workerProblems.length > 0 ? 0 : 1),
				total,
				failures: [...counts.failures, ...workerProblems],
			};
		}
		if (tests.code !== 0) {
			return { kind: "fail", passed: counts.passed, total, failures: [`pytest exited ${tests.code}, see ${ctx.log}`] };
		}
		return { kind: "pass", passed: total, total, unit: "checks" };
	} finally {
		rmSync(testDbEnv, { force: true });
		if (existsSync(junit)) copyFileSync(junit, `${out}/async-junit.xml`);
		rmSync(junit, { force: true });
		await stack.down();
	}
}
