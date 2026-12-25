import { afterEach, expect, test } from "bun:test"
import { act } from "react"

import { themeStorage } from "../../src/lib/storage"
import { type ThemePreference, useTheme } from "../../src/ui/ThemeProvider"
import { colors } from "../../src/ui/tokens.native"
import { appearance } from "../native"
import { host, render } from "./render"

let setPreference: (preference: ThemePreference) => void = () => undefined

function Probe() {
  const theme = useTheme()
  setPreference = theme.setPreference
  return <probe background={theme.colors.background} />
}

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      probe: { background: string }
    }
  }
}

async function background() {
  return host(await render(<Probe />), "probe").background
}

afterEach(async () => {
  appearance.scheme = "light"
  await themeStorage.clear()
})

test("follows the system color scheme by default", async () => {
  expect(await background()).toBe(colors.light.background)
  appearance.scheme = "dark"
  expect(await background()).toBe(colors.dark.background)
})

test("a user override beats the system scheme and survives a remount", async () => {
  const first = await render(<Probe />)
  await act(async () => setPreference("dark"))
  expect(host(first, "probe").background).toBe(colors.dark.background)
  expect(await background()).toBe(colors.dark.background)

  await act(async () => setPreference("system"))
  expect(await background()).toBe(colors.light.background)
})
