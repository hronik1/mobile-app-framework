import { describe, expect, test } from "bun:test"

import { client } from "../../src/client/client.gen"
import { configureApi } from "../../src/lib/api"
import { fetchMeta } from "../../src/lib/meta-fetch"
import { restoreSession, signIn, signOut } from "../../src/lib/session"
import { upgradeGate } from "../../src/lib/upgrade"
import { required } from "../env"

const email = required("FIRST_SUPERUSER")
const password = required("FIRST_SUPERUSER_PASSWORD")

configureApi()
client.setConfig({ baseUrl: required("API_URL") })

describe("against the live API", () => {
  test("signs in, restores the session and hydrates flags", async () => {
    const result = await signIn(email, password)
    expect(result.ok).toBe(true)
    expect((await restoreSession())?.email).toBe(email)
    expect((await fetchMeta())?.flags).toEqual({
      welcome_banner: "Welcome back",
    })
    await signOut()
    expect((await fetchMeta())?.flags).toEqual({
      welcome_banner: "Welcome from flagd",
    })
    expect(upgradeGate.get()).toBeNull()
  })

  test("an outdated app is refused and sent to the upgrade screen", async () => {
    client.setConfig({ headers: { "X-App-Version": "0.9.0" } })
    expect((await signIn(email, password)).ok).toBe(false)
    expect(upgradeGate.get()).toEqual({ minimumVersion: "1.0.0" })
  })
})
