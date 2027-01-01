import { describe, expect, test } from "bun:test"
import { FakeLLM } from "@framework/llm/fake"
import { LlamaRnLLM } from "@framework/llm/llama-rn"
import { LLMError } from "@framework/llm/types"
import { act } from "react"
import type { Root } from "test-renderer"
import { AssistantCard } from "../../src/components/AssistantCard"
import { createLLM, LLMProvider } from "../../src/llm/provider"
import { render } from "./render"

const model = { id: "fake", uri: "fake://model" }

async function mount(llm: FakeLLM): Promise<Root> {
  await llm.load(model)
  return render(
    <LLMProvider llm={llm}>
      <AssistantCard />
    </LLMProvider>,
  )
}

function byId(root: Root, testID: string) {
  const [match] = root.container.queryAll(
    (node) => node.props.testID === testID,
  )
  return match
}

function output(root: Root): string {
  return JSON.stringify(byId(root, "assistant-output")?.children ?? "")
}

async function typePrompt(root: Root, prompt: string) {
  await act(async () => {
    byId(root, "assistant-prompt")?.props.onChangeText(prompt)
  })
}

async function press(root: Root, testID: string) {
  await act(async () => {
    byId(root, testID)?.props.onPress()
  })
}

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const started = performance.now()
  while (!check()) {
    if (performance.now() - started > timeoutMs) throw new Error("timed out")
    await act(async () => {
      await Bun.sleep(10)
    })
  }
}

describe("AssistantCard", () => {
  test("streams tokens into the output", async () => {
    const root = await mount(
      new FakeLLM({ defaultTokens: ["Hi", " there"], tokenDelayMs: 5 }),
    )
    await typePrompt(root, "hello")
    await press(root, "assistant-generate")
    await waitFor(() => output(root).includes("Hi there"))
    await waitFor(() => byId(root, "assistant-stop") === undefined)
    expect(output(root)).not.toContain("▍")
    expect(byId(root, "assistant-error")).toBeUndefined()
  })

  test("Stop cancels mid-stream and keeps the partial text", async () => {
    const root = await mount(
      new FakeLLM({
        defaultTokens: ["One", " two", " three", " four", " five"],
        tokenDelayMs: 30,
      }),
    )
    await typePrompt(root, "count")
    await press(root, "assistant-generate")
    await waitFor(() => output(root).includes("One"))
    expect(byId(root, "assistant-stop")).toBeDefined()
    await press(root, "assistant-stop")
    await waitFor(() => byId(root, "assistant-stop") === undefined)
    const partial = output(root)
    expect(partial).toContain("One")
    expect(partial).not.toContain("five")
    expect(byId(root, "assistant-error")).toBeUndefined()
    await act(async () => {
      await Bun.sleep(120)
    })
    expect(output(root)).toBe(partial)
  })

  test("shows a non-abort error", async () => {
    const root = await mount(
      new FakeLLM({ generateError: { code: "OUT_OF_MEMORY" } }),
    )
    await typePrompt(root, "hello")
    await press(root, "assistant-generate")
    await waitFor(() => byId(root, "assistant-error") !== undefined)
    expect(JSON.stringify(byId(root, "assistant-error")?.children)).toContain(
      "OUT_OF_MEMORY",
    )
    expect(byId(root, "assistant-stop")).toBeUndefined()
  })

  test("unmounting aborts the generation without updating state", async () => {
    const root = await mount(
      new FakeLLM({ defaultTokens: ["a", "b", "c"], tokenDelayMs: 30 }),
    )
    await typePrompt(root, "hello")
    await press(root, "assistant-generate")
    await waitFor(() => output(root).includes("a"))
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args)
    }
    try {
      await act(async () => {
        root.unmount()
      })
      await Bun.sleep(120)
    } finally {
      console.error = original
    }
    expect(errors).toEqual([])
  })
})

describe("createLLM", () => {
  test("fake is the default and llama returns LlamaRnLLM", () => {
    expect(createLLM("fake")).toBeInstanceOf(FakeLLM)
    expect(createLLM("llama")).toBeInstanceOf(LlamaRnLLM)
    expect(() => createLLM("other")).toThrow(LLMError)
  })
})
