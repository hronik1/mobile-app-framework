import { beforeEach, describe, expect, test } from "bun:test"

import { lastRecordedTraceId } from "../../src/api/traceparent"
import { client } from "../../src/client/client.gen"
import { configureApi } from "../../src/lib/api"
import { fetchMeta } from "../../src/lib/meta-fetch"

const TRACEPARENT = /^00-([0-9a-f]{32})-[0-9a-f]{16}-01$/

const seen: (string | null)[] = []
const server = Bun.serve({
  port: 0,
  fetch(request) {
    seen.push(request.headers.get("traceparent"))
    return Response.json({
      api_version: "v1",
      min_supported_app_version: "1.0.0",
      flags: {},
    })
  },
})

beforeEach(() => {
  configureApi()
  client.setConfig({ baseUrl: server.url.origin })
  seen.length = 0
})

describe("traceparent", () => {
  test("every API call carries a sampled W3C traceparent with fresh ids", async () => {
    await fetchMeta()
    await fetchMeta()
    expect(seen).toHaveLength(2)
    for (const header of seen) expect(header).toMatch(TRACEPARENT)
    expect(seen[0]).not.toBe(seen[1])
  })

  test("records the trace id of the latest call for inspection", async () => {
    await fetchMeta()
    const match = TRACEPARENT.exec(seen[0] ?? "")
    expect(match?.[1]).toBeDefined()
    expect(lastRecordedTraceId()).toBe(match?.[1] ?? null)
  })
})
