import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { Stack } from "./compose";
import { SetupError } from "./errors";
import { parseJunit } from "./junit";
import type { LayerContext } from "./layers";
import type { Outcome } from "./result";
import { workflowTestMounts } from "./temporal";
import { checkTrace } from "./trace";
import { checkWorkersAfter, checkWorkersBefore, inspectWorkers } from "./workers";

const TRACE_TIMEOUT_MS = 30_000;

export async function asyncLayer(ctx: LayerContext): Promise<Outcome> {
	const testDbEnv = `${ctx.root}/verify-out/async-test-db.env`;
	const out = `${ctx.root}/verify-out`;
	const stack = new Stack(ctx.root, "async", ctx.log);
	const junit = `${out}/async-${stack.project}-junit.xml`;
	const traced = ctx.features.observability !== "none";
	const workflows = ctx.features.async === "outbox+workflows";
	const traceDir = `${out}/otel-${stack.project}`;
	let uid = "0:0";
	if (process.getuid !== undefined && process.getgid !== undefined) uid = `${process.getuid()}:${process.getgid()}`;
	mkdirSync(traceDir, { recursive: true });
	rmSync(junit, { force: true });
	if (traced) {
		Object.assign(stack.env, {
			COMPOSE_PROFILES: "observability",
			VERIFY_OTEL: "1",
			VERIFY_OTEL_DIR: traceDir,
			VERIFY_USER: uid,
		});
	}
	try {
		await stack.up(traced ? ["db", "otel-collector", "backend", "worker"] : ["db", "worker"]);
		await stack.must(["up", "-d", "--no-recreate", "--scale", "worker=2", "worker"], "scale worker to 2");
		const workersBefore = await inspectWorkers((args) => stack.compose(args));
		const beforeProblems = checkWorkersBefore(workersBefore);
		const names = ["POSTGRES_PASSWORD", "APP_MIGRATOR_PASSWORD", "APP_RUNTIME_PASSWORD"];
		const testDbLines = names.map((n) => {
			const value = stack.env[n];
			if (!value) throw new SetupError(`.env.example has no ${n}`);
			return `${n}=${value}`;
		});
		await Bun.write(testDbEnv, testDbLines.join(String.fromCharCode(10)), { mode: 0o644 });
		const tests = await stack.compose([
			"run",
			"--rm",
			"--no-deps",
			"--user",
			uid,
			"-v",
			`${ctx.root}/backend/tests:/app/backend/tests:ro`,
			...(workflows ? workflowTestMounts(ctx.root) : []),
			"-v",
			`${testDbEnv}:/app/.verify-test-db.env:ro`,
			"-v",
			`${out}:/out`,
			"-e",
			"COVERAGE_FILE=/tmp/.coverage",
			"-e",
			"PYTHONDONTWRITEBYTECODE=1",
			"-e",
			"OTEL_EXPORTER_OTLP_ENDPOINT=",
			"backend",
			"pytest",
			"-p",
			"no:cacheprovider",
			`--junitxml=/out/async-${stack.project}-junit.xml`,
			"tests/outbox",
			...(workflows ? ["tests/workflows"] : []),
			...ctx.passthrough,
		]);
		const file = Bun.file(junit);
		if (!(await file.exists())) {
			return { kind: "fail", passed: 0, total: 0, failures: [`pytest startup failed, see ${ctx.log}`] };
		}
		const counts = parseJunit(await file.text());
		const superuser = stack.env.FIRST_SUPERUSER;
		const superuserPassword = stack.env.FIRST_SUPERUSER_PASSWORD;
		if (!superuser || !superuserPassword) throw new SetupError(".env.example has no FIRST_SUPERUSER or FIRST_SUPERUSER_PASSWORD");
		const traceProblems = traced
			? await checkTrace({
					baseUrl: `http://${(await stack.must(["port", "backend", "8000"], "find the API port")).out.trim()}`,
					username: superuser,
					password: superuserPassword,
					exportFile: `${traceDir}/traces.jsonl`,
					timeoutMs: TRACE_TIMEOUT_MS,
				})
			: [];
		const workerProblems = [...beforeProblems, ...checkWorkersAfter(workersBefore, await inspectWorkers((args) => stack.compose(args)))];
		const stackChecks = [workerProblems, ...(traced ? [traceProblems] : [])];
		const total = counts.total + stackChecks.length;
		const passed = counts.passed + stackChecks.filter((problems) => problems.length === 0).length;
		const failures = [...counts.failures, ...workerProblems, ...traceProblems];
		if (failures.length > 0) {
			return { kind: "fail", passed, total, failures };
		}
		if (tests.code !== 0) {
			return { kind: "fail", passed: counts.passed, total, failures: [`pytest exited ${tests.code}, see ${ctx.log}`] };
		}
		return { kind: "pass", passed: total, total, unit: "checks" };
	} finally {
		rmSync(testDbEnv, { force: true });
		if (existsSync(junit)) copyFileSync(junit, `${out}/async-junit.xml`);
		const exported = `${traceDir}/traces.jsonl`;
		if (existsSync(exported)) copyFileSync(exported, `${out}/async-traces.jsonl`);
		rmSync(junit, { force: true });
		await stack.down();
		rmSync(traceDir, { recursive: true, force: true });
	}
}
