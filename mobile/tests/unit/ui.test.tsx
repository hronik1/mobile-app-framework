import { afterAll, describe, expect, test } from "bun:test"

import { Button, Input, Text } from "../../src/ui"
import { platform } from "../native"
import { host, render, style } from "./render"

const noop = () => undefined

afterAll(() => {
  platform.OS = "web"
})

describe.each([
  ["ios", 44],
  ["android", 48],
  ["web", 44],
])("touch targets on %s", (os, minimum) => {
  test.each([
    ["Button", "Pressable", <Button key="b" onPress={noop} title="Go" />],
    ["Input", "TextInput", <Input key="i" label="Email" />],
  ])("%s is at least the platform minimum", async (_, type, element) => {
    platform.OS = os
    const rendered = await render(element)
    expect(style(host(rendered, type)).minHeight).toBe(minimum)
  })
})

describe("accessibility props", () => {
  test("a button is labelled by its title and reports disabled", async () => {
    const button = host(
      await render(<Button disabled onPress={noop} title="Save" />),
      "Pressable",
    )
    expect(button.accessibilityRole).toBe("button")
    expect(button.accessibilityLabel).toBe("Save")
    expect(button.accessibilityState).toEqual({ disabled: true })
  })

  test("title text is a header and always scales with the system font", async () => {
    const text = host(await render(<Text variant="title">Home</Text>), "Text")
    expect(text.accessibilityRole).toBe("header")
    expect(text.allowFontScaling).toBe(true)
    expect(style(text).height).toBeUndefined()
  })

  test("an input error is announced and attached to the field", async () => {
    const rendered = await render(<Input error="Required" label="Email" />)
    const field = host(rendered, "TextInput")
    expect(field.accessibilityLabel).toBe("Email")
    expect(field.accessibilityHint).toBe("Required")
    expect(JSON.stringify(rendered.container.toJSON())).toContain('"alert"')
  })
})
