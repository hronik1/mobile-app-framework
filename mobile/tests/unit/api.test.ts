import { afterAll, beforeEach, describe, expect, test } from "bun:test"

import { client } from "../../src/client/client.gen"
import { configureApi } from "../../src/lib/api"
import { fetchMeta } from "../../src/lib/meta-fetch"
import { restoreSession, signIn } from "../../src/lib/session"
import { tokenStorage } from "../../src/lib/storage"
import { upgradeGate } from "../../src/lib/upgrade"

type Reply = { status: number; body: object }

const seen: Headers[] = []
let reply: Reply = { status: 200, body: {} }
const server = Bun.serve({
  port: 0,
  fetch(request) {
    seen.push(new Headers(request.headers))
    return Response.json(reply.body, { status: reply.status })
  },
})

function meta(minimum: string): Reply {
  return {
    status: 200,
    body: {
      api_version: "v1",
      min_supported_app_version: minimum,
      flags: { welcome_banner: "hi" },
    },
  }
}

beforeEach(async () => {
  configureApi()
  client.setConfig({ baseUrl: server.url.origin })
  await tokenStorage.clear()
  upgradeGate.reset()
  seen.length = 0
})

afterAll(() => server.stop(true))

describe("requests", () => {
  test("carry the app version, and the token once there is one", async () => {
    reply = meta("1.0.0")
    await fetchMeta()
    await tokenStorage.write("secret-token")
    await fetchMeta()
    expect(seen.map((r) => r.get("X-App-Version"))).toEqual(["1.0.0", "1.0.0"])
    expect(seen.map((r) => r.get("Authorization"))).toEqual([
      null,
      "Bearer secret-token",
    ])
  })
})

describe("upgrade gate", () => {
  test("opens on a 426 from any call and keeps the token", async () => {
    await tokenStorage.write("secret-token")
    reply = { status: 426, body: { min_supported_app_version: "2.0.0" } }
    expect(await restoreSession()).toBeNull()
    expect(upgradeGate.get()).toEqual({ minimumVersion: "2.0.0" })
    expect(await tokenStorage.read()).toBe("secret-token")
  })

  test("opens when meta asks for a newer version", async () => {
    reply = meta("1.0.1")
    await fetchMeta()
    expect(upgradeGate.get()).toEqual({ minimumVersion: "1.0.1" })
  })

  test("stays shut when this version is supported", async () => {
    reply = meta("0.9.12")
    expect((await fetchMeta())?.flags).toEqual({ welcome_banner: "hi" })
    expect(upgradeGate.get()).toBeNull()
  })
})

describe("session", () => {
  test("drops a rejected token", async () => {
    await tokenStorage.write("stale")
    reply = { status: 403, body: { detail: "Could not validate credentials" } }
    expect(await restoreSession()).toBeNull()
    expect(await tokenStorage.read()).toBeNull()
  })

  test("keeps the token through a server error", async () => {
    await tokenStorage.write("good")
    reply = { status: 503, body: {} }
    expect(await restoreSession()).toBeNull()
    expect(await tokenStorage.read()).toBe("good")
  })

  test("reports why sign-in failed and stores nothing", async () => {
    reply = { status: 400, body: { detail: "Incorrect email or password" } }
    expect(await signIn("a@example.com", "nope")).toEqual({
      ok: false,
      message: "Incorrect email or password",
    })
    expect(await tokenStorage.read()).toBeNull()
  })

  test("says when the server cannot be reached", async () => {
    client.setConfig({ baseUrl: "http://127.0.0.1:1" })
    expect(await signIn("a@example.com", "password")).toEqual({
      ok: false,
      message: "Cannot reach the server. Try again.",
    })
  })
})
