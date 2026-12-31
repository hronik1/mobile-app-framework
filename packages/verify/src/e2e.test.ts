import { describe, expect, test } from "bun:test";
import { outboxQuery, parseAppResult, psqlArgs, senderTraceId, serverSpanSeen, temporalSmokeEnabled } from "./e2e";

const ITEM = "666bd75a-844b-4a74-955c-0be132b9b510";
const TRACE = "266d89c5c13892308387d652f18c5fc7";

function exportLine(traceId: string, kind: number, service: string): string {
	const span = { traceId, spanId: "a", name: "n", kind };
	return `${JSON.stringify({
		resourceSpans: [
			{ resource: { attributes: [{ key: "service.name", value: { stringValue: service } }] }, scopeSpans: [{ spans: [span] }] },
		],
	})}\n`;
}

describe("./verify e2e", () => {
	test("runs the Temporal smoke with workflows or --real", () => {
		expect(temporalSmokeEnabled({ async: "outbox+workflows" }, false)).toBe(true);
		expect(temporalSmokeEnabled({ async: "outbox" }, true)).toBe(true);
		expect(temporalSmokeEnabled({ async: "outbox" }, false)).toBe(false);
		expect(temporalSmokeEnabled({ async: "none" }, false)).toBe(false);
	});

	test("accepts the app flow result and rejects missing fields", () => {
		const good = JSON.stringify({ title: "e2e item", itemId: ITEM, traceId: TRACE });
		expect(parseAppResult(good, "playwright")).toEqual({ title: "e2e item", itemId: ITEM, traceId: TRACE, driver: "playwright" });
		expect(parseAppResult(JSON.stringify({ title: "e2e item", itemId: ITEM, traceId: "00-bad" }), "playwright")).toBe(
			"the app flow result has no traceparent trace id",
		);
		expect(parseAppResult(JSON.stringify({ title: "e2e item", itemId: "x", traceId: TRACE }), "maestro")).toBe(
			"the app flow result has no item id",
		);
		expect(parseAppResult("", "playwright")).toBe("the app flow wrote no readable result");
	});

	test("finds the backend HTTP server span of the app trace only", () => {
		const spans = exportLine(TRACE, 3, "backend") + exportLine(TRACE, 2, "backend");
		expect(serverSpanSeen(spans, TRACE)).toBe(true);
		expect(serverSpanSeen(exportLine(TRACE, 3, "backend"), TRACE)).toBe(false);
		expect(serverSpanSeen(spans, "0".repeat(32))).toBe(false);
		expect(serverSpanSeen("", TRACE)).toBe(false);
	});

	test("builds the outbox query only for a uuid item id", () => {
		expect(outboxQuery(ITEM)).toContain(`payload->>'item_id' = '${ITEM}'`);
		expect(() => outboxQuery("' OR true --")).toThrow();
	});
	test("passes POSTGRES_USER and POSTGRES_DB from stack env to psql", () => {
		const args = psqlArgs({ POSTGRES_USER: "custom_owner", POSTGRES_DB: "custom_db" }, "SELECT 1");
		expect(args).toEqual(["exec", "-T", "db", "psql", "-U", "custom_owner", "-d", "custom_db", "-tAc", "SELECT 1"]);
		expect(args).not.toContain("postgres");
		expect(args).not.toContain("app");
		expect(() => psqlArgs({ POSTGRES_DB: "custom_db" }, "SELECT 1")).toThrow("POSTGRES_USER and POSTGRES_DB");
		expect(() => psqlArgs({ POSTGRES_USER: "custom_owner" }, "SELECT 1")).toThrow("POSTGRES_USER and POSTGRES_DB");
	});

	test("reads the sender trace id from the last-trace-id element of the Maestro hierarchy", () => {
		const hierarchy = JSON.stringify({
			attributes: {},
			children: [
				{ attributes: { "resource-id": "item-title-input", text: "e2e item" }, children: [] },
				{ attributes: { "resource-id": "com.example.app:id/last-trace-id", text: TRACE }, children: [] },
			],
		});
		expect(senderTraceId("Running on emulator\n" + hierarchy)).toBe(TRACE);
		expect(
			senderTraceId(JSON.stringify({ attributes: { accessibilityText: "last-trace-id" }, children: [{ attributes: { text: TRACE } }] })),
		).toBe(TRACE);
	});

	test("returns no sender trace id when the screen shows none, even if the outbox stored one", () => {
		const hierarchy = JSON.stringify({ attributes: {}, children: [{ attributes: { "resource-id": "items-list", text: TRACE } }] });
		expect(senderTraceId(hierarchy)).toBeUndefined();
		expect(senderTraceId("no device connected")).toBeUndefined();
	});
});
