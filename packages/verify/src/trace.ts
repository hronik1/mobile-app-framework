import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const SPAN_KIND_SERVER = 2;
const POLL_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;

export type Span = {
	traceId: string;
	spanId: string;
	parentSpanId: string;
	name: string;
	kind: number;
	service: string;
	statement: string;
};

type Attribute = { key: string; value: { stringValue?: string } };
type Export = {
	resourceSpans?: {
		resource?: { attributes?: Attribute[] };
		scopeSpans?: { spans?: (Partial<Span> & { attributes?: Attribute[] })[] }[];
	}[];
};

function attribute(attributes: Attribute[] | undefined, key: string): string {
	return attributes?.find((a) => a.key === key)?.value.stringValue ?? "";
}

/** Read the collector's file export: one OTLP JSON object per line. */
export function parseSpans(jsonl: string): Span[] {
	const spans: Span[] = [];
	// The text after the last newline is a line the collector is still writing.
	for (const line of jsonl.split("\n").slice(0, -1)) {
		if (!line.trim()) continue;
		for (const resource of (JSON.parse(line) as Export).resourceSpans ?? []) {
			const service = attribute(resource.resource?.attributes, "service.name");
			for (const scope of resource.scopeSpans ?? []) {
				for (const span of scope.spans ?? []) {
					spans.push({
						traceId: span.traceId ?? "",
						spanId: span.spanId ?? "",
						parentSpanId: span.parentSpanId ?? "",
						name: span.name ?? "",
						kind: span.kind ?? 0,
						service,
						statement: attribute(span.attributes, "db.statement"),
					});
				}
			}
		}
	}
	return spans;
}

/** Whether `ancestor` is on the parent chain of `span`. */
function descendsFrom(spans: Span[], span: Span, ancestor: Span): boolean {
	const byId = new Map(spans.map((s) => [s.spanId, s]));
	const seen = new Set<string>();
	for (let id = span.parentSpanId; id && !seen.has(id); id = byId.get(id)?.parentSpanId ?? "") {
		if (id === ancestor.spanId) return true;
		seen.add(id);
	}
	return false;
}

/** What is missing for one trace to cover the request, the outbox insert, and the worker handler. */
export function traceProblems(spans: Span[], traceId: string): string[] {
	const trace = spans.filter((span) => span.traceId === traceId);
	const server = trace.find((span) => span.service === "backend" && span.kind === SPAN_KIND_SERVER);
	if (!server) return [`trace ${traceId}: no backend HTTP server span`];
	const problems: string[] = [];
	const insert = trace.find((span) => span.service === "backend" && span.statement.startsWith("INSERT INTO outbox "));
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

/** Create an item, which publishes item.created, under a new trace. Returns the trace id. */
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

/** Send one request and wait until the collector has its whole trace. Returns the problems. */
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
