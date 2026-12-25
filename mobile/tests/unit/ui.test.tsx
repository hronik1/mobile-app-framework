import { afterAll, describe, expect, test } from "bun:test"

import {
  Button,
  Card,
  EmptyState,
  Input,
  ListRow,
  Screen,
  StreamingText,
  Text,
  Toast,
} from "../../src/ui"
import { announced, platform } from "../native"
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
    ["ListRow", "Pressable", <ListRow key="l" onPress={noop} title="Row" />],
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

  test("a pressable row reads its title and subtitle", async () => {
    const row = host(
      await render(<ListRow onPress={noop} subtitle="dark" title="Theme" />),
      "Pressable",
    )
    expect(row.accessibilityRole).toBe("button")
    expect(row.accessibilityLabel).toBe("Theme, dark")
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

  test("streaming text is a polite live region without the cursor in its label", async () => {
    const text = host(
      await render(<StreamingText streaming text="Hello" />),
      "Text",
    )
    expect(text.accessibilityLiveRegion).toBe("polite")
    expect(text.accessibilityLabel).toBe("Hello")
  })

  test("a toast is announced on iOS", async () => {
    platform.OS = "ios"
    await render(<Toast message="Saved" onDismiss={noop} />)
    expect(announced).toEqual(["Saved"])
  })
})

test("containers render their content", async () => {
  const rendered = await render(
    <Screen>
      <Card>
        <EmptyState
          action={{ title: "Retry", onPress: noop }}
          message="Try later"
          title="Nothing here"
        />
      </Card>
    </Screen>,
  )
  const output = JSON.stringify(rendered.container.toJSON())
  for (const text of ["Nothing here", "Try later", "Retry"]) {
    expect(output).toContain(text)
  }
})
