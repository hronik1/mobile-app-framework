import { describe, expect, test } from "bun:test";
import { parseSpans, type Span, traceProblems } from "./trace";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const span = (over: Partial<Span>): Span => ({
	traceId: TRACE,
	spanId: "s",
	parentSpanId: undefined,
	name: "",
	kind: 3,
	service: "backend",
	statement: "",
	...over,
});
const server = span({ spanId: "server", kind: 2, name: "POST /api/v1/items/" });
const insert = span({ spanId: "insert", parentSpanId: "server", statement: "INSERT INTO outbox (id) VALUES ($1)" });
const handler = span({ spanId: "handler", parentSpanId: "server", service: "worker", name: "outbox.handle item.created" });

describe("traceProblems", () => {
	test("accepts one trace with the request, the outbox insert, and the handler", () => {
		expect(traceProblems([server, insert, handler], TRACE)).toEqual([]);
	});

	test("accepts an insert further down the request span", () => {
		const session = span({ spanId: "session", parentSpanId: "server" });
		expect(traceProblems([server, session, { ...insert, parentSpanId: "session" }, handler], TRACE)).toEqual([]);
	});

	test.each([
		["server", [insert, handler], "no backend HTTP server span"],
		["insert", [server, handler], "no INSERT INTO outbox span"],
		["handler", [server, insert], "no worker span"],
		["handler in another trace", [server, insert, { ...handler, traceId: "other" }], "no worker span"],
		["handler parent", [server, insert, { ...handler, parentSpanId: "DOES-NOT-EXIST" }], "not a child of the request span"],
		[
			"insert parent",
			[server, { ...insert, parentSpanId: "DOES-NOT-EXIST" }, handler],
			"INSERT INTO outbox span is not under the request span",
		],
		[
			"insert parent in a loop",
			[server, { ...insert, parentSpanId: "insert" }, handler],
			"INSERT INTO outbox span is not under the request span",
		],
	])("reports a missing or wrong %s", (_what, spans, problem) => {
		expect(traceProblems(spans, TRACE).join()).toContain(problem);
	});
});

test("parseSpans reads the collector export and skips a half-written line", () => {
	const value = (stringValue: string) => ({ stringValue });
	const line = JSON.stringify({
		resourceSpans: [
			{
				resource: { attributes: [{ key: "service.name", value: value("worker") }] },
				scopeSpans: [
					{ spans: [{ traceId: TRACE, spanId: "a", name: "n", kind: 5, attributes: [{ key: "db.statement", value: value("SELECT 1") }] }] },
				],
			},
		],
	});

	expect(parseSpans(`${line}\n{"resourceSpans":[`)).toEqual([
		span({ spanId: "a", name: "n", kind: 5, service: "worker", statement: "SELECT 1", parentSpanId: undefined }),
	]);
});

test("parseSpans fails naming a missing required span field", () => {
	const full = { traceId: TRACE, spanId: "a", name: "n", kind: 5 };
	const line = (fields: object, service?: string) => {
		const attributes = service === undefined ? [] : [{ key: "service.name", value: { stringValue: service } }];
		return `${JSON.stringify({ resourceSpans: [{ resource: { attributes }, scopeSpans: [{ spans: [fields] }] }] })}
`;
	};
	for (const field of ["traceId", "spanId", "name", "kind"] as const) {
		const rest = Object.fromEntries(Object.entries(full).filter(([key]) => key !== field));
		expect(() => parseSpans(line(rest, "worker"))).toThrow(`OTLP span has no ${field}`);
	}
	expect(() => parseSpans(line(full))).toThrow("OTLP span has no resource attribute service.name");
});
