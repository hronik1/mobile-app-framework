import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { SetupError } from "./errors";

const SPAN_KIND_SERVER = 2;
const POLL_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;

export type Span = {
	traceId: string;
	spanId: string;
	parentSpanId: string | undefined;
	name: string;
	kind: number;
	service: string;
	statement: string | undefined;
};

type Attribute = { key: string; value: { stringValue?: string } };
type Export = {
	resourceSpans?: {
		resource?: { attributes?: Attribute[] };
		scopeSpans?: { spans?: (Partial<Span> & { attributes?: Attribute[] })[] }[];
	}[];
};

function attribute(attributes: Attribute[] | undefined, key: string): string | undefined {
	return attributes?.find((a) => a.key === key)?.value.stringValue;
}

export function parseSpans(jsonl: string): Span[] {
	const spans: Span[] = [];
	for (const line of jsonl.split("\n").slice(0, -1)) {
		if (!line.trim()) continue;
		for (const resource of (JSON.parse(line) as Export).resourceSpans ?? []) {
			const service = attribute(resource.resource?.attributes, "service.name");
			for (const scope of resource.scopeSpans ?? []) {
				for (const span of scope.spans ?? []) {
					spans.push({
						traceId: required(span.traceId, "traceId"),
						spanId: required(span.spanId, "spanId"),
						parentSpanId: span.parentSpanId,
						name: required(span.name, "name"),
						kind: required(span.kind, "kind"),
						service: required(service, "resource attribute service.name"),
						statement: attribute(span.attributes, "db.statement"),
					});
				}
			}
		}
	}
	return spans;
}

function required<T>(value: T | undefined, field: string): T {
	if (value === undefined) throw new SetupError(`OTLP span has no ${field}`);
	return value;
}

function descendsFrom(spans: Span[], span: Span, ancestor: Span): boolean {
	const byId = new Map(spans.map((s) => [s.spanId, s]));
	const seen = new Set<string>();
	for (let id = span.parentSpanId; id !== undefined && !seen.has(id); id = byId.get(id)?.parentSpanId) {
		if (id === ancestor.spanId) return true;
		seen.add(id);
	}
	return false;
}

export function traceProblems(spans: Span[], traceId: string): string[] {
	const trace = spans.filter((span) => span.traceId === traceId);
	const server = trace.find((span) => span.service === "backend" && span.kind === SPAN_KIND_SERVER);
	if (!server) return [`trace ${traceId}: no backend HTTP server span`];
	const problems: string[] = [];
	const insert = trace.find((span) => span.service === "backend" && span.statement?.startsWith("INSERT INTO outbox "));
	if (!insert) {
		problems.push(`trace ${traceId}: no INSERT INTO outbox span`);
	} else if (!descendsFrom(trace, insert, server)) {
		problems.push(`trace ${traceId}: the INSERT INTO outbox span is not under the request span`);
	}
	const handler = trace.find((span) => span.service === "worker" && span.name === "outbox.handle item.created");
	if (!handler) {
		problems.push(`trace ${traceId}: no worker span "outbox.handle item.created"`);
	} else if (handler.parentSpanId !== server.spanId) {
		problems.push(`trace ${traceId}: the handler span is not a child of the request span`);
	}
	return problems;
}

async function post(url: string, init: RequestInit): Promise<unknown> {
	const response = await fetch(url, { ...init, method: "POST", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	if (!response.ok) throw new Error(`POST ${new URL(url).pathname} returned ${response.status}`);
	return response.json();
}

async function createTracedItem(baseUrl: string, username: string, password: string): Promise<string> {
	const api = `${baseUrl}/api/v1`;
	const token = (await post(`${api}/login/access-token`, { body: new URLSearchParams({ username, password }) })) as {
		access_token: string;
	};
	const traceId = randomBytes(16).toString("hex");
	await post(`${api}/items/`, {
		headers: {
			Authorization: `Bearer ${token.access_token}`,
			"Content-Type": "application/json",
			traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01`,
		},
		body: JSON.stringify({ title: "verify trace" }),
	});
	return traceId;
}

export type TraceCheck = { baseUrl: string; username: string; password: string; exportFile: string; timeoutMs: number };

export async function checkTrace(check: TraceCheck): Promise<string[]> {
	let traceId: string;
	try {
		traceId = await createTracedItem(check.baseUrl, check.username, check.password);
	} catch (error) {
		return [`trace request failed: ${error instanceof Error ? error.message : String(error)}`];
	}
	const deadline = Date.now() + check.timeoutMs;
	for (;;) {
		const exported = existsSync(check.exportFile) ? readFileSync(check.exportFile, "utf8") : "";
		const problems = traceProblems(parseSpans(exported), traceId);
		if (problems.length === 0 || Date.now() >= deadline) return problems;
		await Bun.sleep(POLL_MS);
	}
}
