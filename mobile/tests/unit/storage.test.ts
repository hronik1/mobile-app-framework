import { afterAll, describe, expect, test } from "bun:test"

import { tokenStorage } from "../../src/lib/storage"
import { keychain, platform } from "../native"

afterAll(() => {
  platform.OS = "web"
})

describe("token storage", () => {
  for (const os of ["ios", "android", "web"]) {
    test(`round-trips and clears the token on ${os}`, async () => {
      platform.OS = os
      await tokenStorage.write("token-1")
      expect(await tokenStorage.read()).toBe("token-1")
      expect(keychain.size).toBe(os === "web" ? 0 : 1)
      await tokenStorage.clear()
      expect(await tokenStorage.read()).toBeNull()
      expect(keychain.size).toBe(0)
    })
  }
})
