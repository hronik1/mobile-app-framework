import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { client } from "../../../mobile/src/client/client.gen";
import { ItemsService, LoginService } from "../../../mobile/src/client/sdk.gen";
import { Stack } from "./compose";
import { SetupError } from "./errors";
import type { LayerContext } from "./layers";
import { exposeApiPort, hostDeps, type MobileDeps, simulatorReady } from "./mobile";
import { run } from "./proc";
import type { Outcome } from "./result";
import { parseSpans } from "./trace";

const TRACE_TIMEOUT_MS = 30_000;
const WORKFLOW_TIMEOUT_S = 60;
const POLL_MS = 500;
const SPAN_KIND_SERVER = 2;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;

export type AppResult = { title: string; itemId: string; traceId: string; driver: "playwright" | "maestro" };

export function temporalSmokeEnabled(features: { async: string }, real: boolean): boolean {
	return features.async === "outbox+workflows" || real;
}

export function parseAppResult(text: string, driver: AppResult["driver"]): AppResult | string {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return "the app flow wrote no readable result";
	}
	if (typeof raw !== "object" || raw === null) return "the app flow result is not an object";
	const { title, itemId, traceId } = raw as Record<string, unknown>;
	if (typeof title !== "string" || title === "") return "the app flow result has no item title";
	if (typeof itemId !== "string" || !UUID.test(itemId)) return "the app flow result has no item id";
	if (typeof traceId !== "string" || !TRACE_ID.test(traceId)) return "the app flow result has no traceparent trace id";
	return { title, itemId, traceId, driver };
}

export function serverSpanSeen(jsonl: string, traceId: string): boolean {
	return parseSpans(jsonl).some((span) => span.traceId === traceId && span.service === "backend" && span.kind === SPAN_KIND_SERVER);
}

export function outboxQuery(itemId: string): string {
	if (!UUID.test(itemId)) throw new SetupError(`not an item id: ${itemId}`);
	return `SELECT count(*) FROM outbox WHERE type = 'item.created' AND payload->>'item_id' = '${itemId}'`;
}

export function psqlArgs(env: Record<string, string>, sql: string): string[] {
	const user = env.POSTGRES_USER;
	const database = env.POSTGRES_DB;
	if (!user || !database) throw new SetupError("POSTGRES_USER and POSTGRES_DB must be set in .env.example");
	return ["exec", "-T", "db", "psql", "-U", user, "-d", database, "-tAc", sql];
}

const TEMPORAL_SMOKE = `
import asyncio, uuid
from temporalio.client import Client
from app.core.config import settings
from app.workflows.onboarding import OnboardUser

async def main():
    client = await Client.connect(settings.TEMPORAL_ADDRESS, namespace=settings.TEMPORAL_NAMESPACE)
    workflow_id = f"verify-e2e-{uuid.uuid4()}"
    handle = await client.start_workflow("OnboardUser", OnboardUser(user_id="verify-e2e"), id=workflow_id, task_queue=settings.TEMPORAL_TASK_QUEUE)
    deadline = asyncio.get_running_loop().time() + ${WORKFLOW_TIMEOUT_S}
    while True:
        history = await handle.fetch_history()
        done = [e for e in history.events if e.HasField("activity_task_completed_event_attributes")]
        if done:
            print(f"workflow {workflow_id} ran {len(done)} activity on the compose worker")
            return
        if asyncio.get_running_loop().time() > deadline:
            raise SystemExit(f"workflow {workflow_id} completed no activity within ${WORKFLOW_TIMEOUT_S}s")
        await asyncio.sleep(0.5)

asyncio.run(main())
`;

async function must(cmd: string[], cwd: string, log: string, env: Record<string, string> = {}): Promise<void> {
	const result = await run(cmd, { cwd, log, env });
	if (result.code !== 0) throw new SetupError(`${cmd.join(" ")} failed, see ${log}`);
}

async function playwrightFlow(ctx: LayerContext, api: string, stack: Stack, resultPath: string): Promise<AppResult | string> {
	const superuser = stack.env.FIRST_SUPERUSER;
	const superuserPassword = stack.env.FIRST_SUPERUSER_PASSWORD;
	if (!superuser || !superuserPassword) throw new SetupError(".env.example has no FIRST_SUPERUSER or FIRST_SUPERUSER_PASSWORD");
	const mobile = `${ctx.root}/mobile`;
	const env = {
		EXPO_PUBLIC_API_URL: api,
		EXPO_PUBLIC_LLM: "fake",
		FIRST_SUPERUSER: superuser,
		FIRST_SUPERUSER_PASSWORD: superuserPassword,
		E2E_RESULT_PATH: resultPath,
	};
	await must(["bun", "install", "--frozen-lockfile"], mobile, ctx.log);
	await must(["bunx", "playwright", "install", "chromium"], mobile, ctx.log);
	await must(["bun", "run", "export:web"], mobile, ctx.log, env);
	const tests = await run(["bunx", "playwright", "test", "e2e/items.spec.ts"], { cwd: mobile, log: ctx.log, env });
	if (tests.code !== 0) return `the Expo Web flow failed, see ${ctx.log}`;
	if (!existsSync(resultPath)) return "the Expo Web flow wrote no result file";
	return parseAppResult(readFileSync(resultPath, "utf8"), "playwright");
}

async function maestroFlow(ctx: LayerContext, stack: Stack, title: string): Promise<AppResult | string> {
	const superuser = stack.env.FIRST_SUPERUSER;
	const superuserPassword = stack.env.FIRST_SUPERUSER_PASSWORD;
	if (!superuser || !superuserPassword) throw new SetupError(".env.example has no FIRST_SUPERUSER or FIRST_SUPERUSER_PASSWORD");
	const result = await run(
		[
			"maestro",
			"test",
			"-e",
			`EMAIL=${superuser}`,
			"-e",
			`PASSWORD=${superuserPassword}`,
			"-e",
			`ITEM_TITLE=${title}`,
			"mobile/.maestro/login-and-items.yaml",
		],
		{
			cwd: ctx.root,
			log: ctx.log,
			env: { EXPO_PUBLIC_LLM: "fake" },
		},
	);
	if (result.code !== 0) return `the Maestro flow failed, see ${ctx.log}`;
	const hierarchy = await run(["maestro", "hierarchy"], { cwd: ctx.root, log: ctx.log });
	const traceId = hierarchy.code === 0 ? senderTraceId(hierarchy.out) : undefined;
	if (traceId === undefined) return "the Maestro hierarchy shows no sender trace id";
	const literal = title.replaceAll("'", "''");
	const rows = await stack.compose(psqlArgs(stack.env, `SELECT id FROM item WHERE title = '${literal}' ORDER BY created_at DESC LIMIT 1`));
	return parseAppResult(JSON.stringify({ title, itemId: rows.out.trim(), traceId }), "maestro");
}

type HierarchyNode = { attributes?: Record<string, unknown>; children?: unknown };

function isTraceElement(values: string[]): boolean {
	return values.some((v) => v === "last-trace-id" || v.endsWith(":id/last-trace-id"));
}

function attributeStrings(node: unknown): string[] {
	if (typeof node !== "object" || node === null) return [];
	return Object.values((node as HierarchyNode).attributes ?? {}).filter((v): v is string => typeof v === "string");
}

export function senderTraceId(hierarchy: string): string | undefined {
	const start = hierarchy.indexOf("{");
	const end = hierarchy.lastIndexOf("}");
	if (start === -1 || end <= start) return undefined;
	let root: unknown;
	try {
		root = JSON.parse(hierarchy.slice(start, end + 1));
	} catch {
		return undefined;
	}
	const found = new Set<string>();
	const visit = (node: unknown): void => {
		if (typeof node !== "object" || node === null) return;
		const { children } = node as HierarchyNode;
		if (isTraceElement(attributeStrings(node))) {
			const texts = [...attributeStrings(node), ...(Array.isArray(children) ? children.flatMap(attributeStrings) : [])];
			for (const text of texts) if (TRACE_ID.test(text.trim())) found.add(text.trim());
		}
		if (Array.isArray(children)) for (const child of children) visit(child);
	};
	visit(root);
	const [only] = [...found];
	return found.size === 1 ? only : undefined;
}

export async function e2e(ctx: LayerContext, deps: MobileDeps = hostDeps): Promise<Outcome> {
	const out = `${ctx.root}/verify-out`;
	const stack = new Stack(ctx.root, "e2e", ctx.log);
	const temporal = temporalSmokeEnabled(ctx.features, ctx.real);
	const traceDir = `${out}/otel-${stack.project}`;
	const resultPath = `${out}/e2e-app-result.json`;
	mkdirSync(traceDir, { recursive: true });
	rmSync(resultPath, { force: true });
	let uid = "0:0";
	if (process.getuid !== undefined && process.getgid !== undefined) uid = `${process.getuid()}:${process.getgid()}`;
	Object.assign(stack.env, {
		COMPOSE_PROFILES: temporal ? "observability,temporal" : "observability",
		VERIFY_OTEL: "1",
		VERIFY_OTEL_DIR: traceDir,
		VERIFY_USER: uid,
		...(temporal ? { TEMPORAL_ENABLED: "true" } : {}),
	});
	const checks: { name: string; problem: string | null }[] = [];
	try {
		const services = ["db", "backend", "mailpit", "worker", "otel-collector", ...(temporal ? ["temporal", "workflow-worker"] : [])];
		await stack.up(services);
		const api = `http://${(await stack.must(["port", "backend", "8000"], "find the API port")).out.trim()}`;
		const probe = await deps.probe();
		const maestro = simulatorReady(probe);
		let flow: AppResult | string;
		if (maestro) {
			const stopForward = await exposeApiPort(probe, new URL(api).port, ctx.log);
			try {
				flow = await maestroFlow(ctx, stack, `e2e item ${Date.now()}`);
			} finally {
				await stopForward();
			}
		} else {
			flow = await playwrightFlow(ctx, api, stack, resultPath);
		}
		if (typeof flow === "string") return { kind: "fail", passed: 0, total: 1, failures: [flow] };
		checks.push({ name: "app flow", problem: null });

		const superuser = stack.env.FIRST_SUPERUSER;
		const superuserPassword = stack.env.FIRST_SUPERUSER_PASSWORD;
		if (!superuser || !superuserPassword) throw new SetupError(".env.example has no FIRST_SUPERUSER or FIRST_SUPERUSER_PASSWORD");
		client.setConfig({ baseUrl: api });
		const login = await LoginService.loginAccessToken({
			body: { username: superuser, password: superuserPassword },
			throwOnError: false,
		});
		if (!login.data) return { kind: "fail", passed: 1, total: 5, failures: ["could not sign in through the generated client"] };
		const auth = { headers: { Authorization: `Bearer ${login.data.access_token}` } };
		const read = await ItemsService.readItem({ ...auth, path: { id: flow.itemId }, throwOnError: false });
		checks.push({
			name: "generated client",
			problem:
				read.data?.title === flow.title
					? null
					: `the generated client read ${JSON.stringify(read.data?.title ?? null)} for item ${flow.itemId}, the app created ${JSON.stringify(flow.title)}`,
		});

		const rows = await stack.compose(psqlArgs(stack.env, outboxQuery(flow.itemId)));
		const count = Number(rows.out.trim());
		checks.push({
			name: "outbox",
			problem:
				rows.code === 0 && count >= 1
					? null
					: `psql found ${rows.out.trim() || "no result"} item.created outbox rows for item ${flow.itemId}`,
		});

		const exportFile = `${traceDir}/traces.jsonl`;
		const deadline = Date.now() + TRACE_TIMEOUT_MS;
		let seen = false;
		while (!seen && Date.now() < deadline) {
			seen = existsSync(exportFile) && serverSpanSeen(readFileSync(exportFile, "utf8"), flow.traceId);
			if (!seen) await Bun.sleep(POLL_MS);
		}
		checks.push({
			name: "traceparent",
			problem: seen ? null : `trace ${flow.traceId} from the app's traceparent has no backend HTTP server span in the collector export`,
		});

		if (temporal) {
			const smoke = await stack.compose(["exec", "-T", "workflow-worker", "python", "-c", TEMPORAL_SMOKE]);
			checks.push({ name: "temporal", problem: smoke.code === 0 ? null : `the Temporal smoke failed, see ${ctx.log}` });
		}
		const failures = checks.flatMap((check) => (check.problem ? [check.problem] : []));
		const passed = checks.length - failures.length;
		if (failures.length > 0) return { kind: "fail", passed, total: checks.length, failures };
		return { kind: "pass", passed, total: checks.length, unit: "checks" };
	} finally {
		if (temporal) await stack.compose(["--profile", "temporal", "down", "-v", "--remove-orphans"]);
		await stack.down();
	}
}
