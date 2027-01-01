import { describe, expect, test } from "bun:test"

import { runLLMContractTests } from "@framework/llm/contract"
import {
  type LlamaRnBinding,
  type LlamaRnCompletionParams,
  type LlamaRnContext,
  LlamaRnLLM,
  mapLlamaError,
} from "@framework/llm/llama-rn"
import { LLMError, type LLMErrorCode } from "@framework/llm/types"
import { createLLM } from "../../src/llm/provider"

const model = { id: "mock", uri: "file:///models/mock.gguf" }

type MockOptions = {
  tokens?: string[]
  delayMs?: number
  initError?: Error
  completionError?: Error
}

class MockContext implements LlamaRnContext {
  released = false
  stopped = 0
  lastParams: LlamaRnCompletionParams | undefined
  private stopRequested = false

  constructor(private readonly options: MockOptions) {}

  async completion(
    params: LlamaRnCompletionParams,
    callback?: (data: { token: string }) => void,
  ): Promise<{ text: string }> {
    this.lastParams = params
    this.stopRequested = false
    if (this.options.completionError) throw this.options.completionError
    const tokens = this.options.tokens ?? [
      "one",
      " two",
      " three",
      " four",
      " five",
      " six",
    ]
    const limit = params.n_predict ?? tokens.length
    let text = ""
    for (const token of tokens.slice(0, limit)) {
      await Bun.sleep(this.options.delayMs ?? 15)
      if (this.stopRequested || this.released) return { text }
      callback?.({ token })
      text += token
    }
    return { text }
  }

  async stopCompletion(): Promise<void> {
    this.stopped += 1
    this.stopRequested = true
  }

  async release(): Promise<void> {
    this.released = true
    this.stopRequested = true
  }
}

class MockBinding implements LlamaRnBinding {
  context: MockContext | undefined
  model: string | undefined

  constructor(private readonly options: MockOptions = {}) {}

  async initLlama(params: { model: string }): Promise<LlamaRnContext> {
    this.model = params.model
    if (this.options.initError) throw this.options.initError
    this.context = new MockContext(this.options)
    return this.context
  }
}

runLLMContractTests("LlamaRnLLM", () => ({
  llm: new LlamaRnLLM({
    binding: new MockBinding({
      tokens: [
        "one",
        " two",
        " three",
        " four",
        " five",
        " six",
        " seven",
        " eight",
      ],
      delayMs: 25,
    }),
  }),
  model,
  prompt: "contract prompt",
}))

async function loaded(options: MockOptions = {}) {
  const binding = new MockBinding(options)
  const llm = new LlamaRnLLM({ binding })
  await llm.load(model)
  return { llm, binding }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof LLMError) return error.code
    throw error
  }
  throw new Error("expected an LLMError")
}

describe("LlamaRnLLM", () => {
  test("loads the model path from a file uri", async () => {
    const { binding } = await loaded()
    expect(binding.model).toBe("/models/mock.gguf")
  })

  test("streams native tokens in order", async () => {
    const { llm } = await loaded({ tokens: ["Hello", " world"], delayMs: 1 })
    const texts: string[] = []
    const indexes: number[] = []
    for await (const token of llm.generate("hi")) {
      texts.push(token.text)
      indexes.push(token.index)
    }
    expect(texts).toEqual(["Hello", " world"])
    expect(indexes).toEqual([0, 1])
  })

  test("forwards generate options to llama.rn", async () => {
    const { llm, binding } = await loaded({ tokens: ["{}"], delayMs: 1 })
    for await (const _token of llm.generate("hi", {
      maxTokens: 8,
      temperature: 0,
      topP: 0.9,
      seed: 7,
      stop: ["END"],
      jsonSchema: { type: "object" },
    })) {
    }
    expect(binding.context?.lastParams).toEqual({
      prompt: "hi",
      n_predict: 8,
      temperature: 0,
      top_p: 0.9,
      seed: 7,
      stop: ["END"],
      json_schema: JSON.stringify({ type: "object" }),
    })
  })

  test("forwards a grammar", async () => {
    const { llm, binding } = await loaded({ tokens: ["a"], delayMs: 1 })
    for await (const _token of llm.generate("hi", {
      grammar: 'root ::= "a"',
    })) {
    }
    expect(binding.context?.lastParams?.grammar).toBe('root ::= "a"')
  })

  test("return stops the native completion", async () => {
    const { llm, binding } = await loaded({ delayMs: 20 })
    const iterator = llm.generate("hi")[Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)
    await iterator.return?.()
    expect(binding.context?.stopped).toBeGreaterThan(0)
  })

  test("return on a generation that does not own the native completion leaves it running", async () => {
    const { llm, binding } = await loaded({
      tokens: ["one", " two", " three", " four", " five", " six"],
      delayMs: 30,
    })
    const active = llm.generate("hi")[Symbol.asyncIterator]()
    expect((await active.next()).done).toBe(false)

    const unstarted = llm.generate("later")[Symbol.asyncIterator]()
    await unstarted.return?.()

    const busy = llm.generate("busy")[Symbol.asyncIterator]()
    expect(await codeOf(busy.next())).toBe("BUSY")
    await busy.return?.()

    expect(binding.context?.stopped).toBe(0)
    const next = await active.next()
    expect(next.done).toBe(false)
    await active.return?.()
  })

  test("return on a finished or idle-released generation does not stop the next one", async () => {
    const { llm, binding } = await loaded({
      tokens: ["one", " two", " three", " four"],
      delayMs: 20,
    })
    const finished = llm.generate("hi")[Symbol.asyncIterator]()
    while (!(await finished.next()).done) {}

    const idle = llm
      .generate("idle", { idleTimeoutMs: 20 })
      [Symbol.asyncIterator]()
    expect((await idle.next()).done).toBe(false)
    await Bun.sleep(60)
    expect(await codeOf(idle.next())).toBe("IDLE_TIMEOUT")

    const stoppedBefore = binding.context?.stopped ?? 0
    const active = llm.generate("next")[Symbol.asyncIterator]()
    expect((await active.next()).done).toBe(false)
    await finished.return?.()
    await idle.return?.()
    expect(binding.context?.stopped).toBe(stoppedBefore)
    expect((await active.next()).done).toBe(false)
    await active.return?.()
  })

  test("loading another model clears the active generation", async () => {
    const { llm, binding } = await loaded({ delayMs: 30 })
    const active = llm.generate("hi")[Symbol.asyncIterator]()
    expect((await active.next()).done).toBe(false)
    const previous = binding.context
    await llm.load(model)
    expect(previous?.released).toBe(true)
    expect(await codeOf(active.next())).toBe("ABORTED")
    const texts: string[] = []
    for await (const token of llm.generate("again", { maxTokens: 2 })) {
      texts.push(token.text)
    }
    expect(texts.length).toBe(2)
  })

  test("unload releases the native context", async () => {
    const { llm, binding } = await loaded()
    await llm.unload()
    expect(binding.context?.released).toBe(true)
  })

  test.each([
    ["model file not found", "MODEL_NOT_FOUND"],
    ["ENOENT: no such file or directory", "MODEL_NOT_FOUND"],
    [
      "ggml_backend_cpu_buffer_type_alloc_buffer: out of memory",
      "OUT_OF_MEMORY",
    ],
    ["failed to allocate OOM buffer", "OUT_OF_MEMORY"],
    ["Failed to load model", "MODEL_LOAD_FAILED"],
  ] as const)("load error %p maps to %s", async (message, code) => {
    const llm = new LlamaRnLLM({
      binding: new MockBinding({ initError: new Error(message) }),
    })
    expect(await codeOf(llm.load(model))).toBe(code)
  })

  test("a completion context overflow maps to CONTEXT_OVERFLOW", async () => {
    const { llm } = await loaded({
      completionError: new Error(
        "the request exceeds the available context size",
      ),
    })
    const iterator = llm.generate("hi")[Symbol.asyncIterator]()
    expect(await codeOf(iterator.next())).toBe("CONTEXT_OVERFLOW")
  })
})

describe("mapLlamaError", () => {
  test.each([
    ["Could not find model", "MODEL_NOT_FOUND"],
    ["Cannot allocate: out of memory", "OUT_OF_MEMORY"],
    ["context overflow while decoding", "CONTEXT_OVERFLOW"],
    ["Failed to load model", "MODEL_LOAD_FAILED"],
    ["sampler exploded", "RUNTIME"],
  ] as const)("%p becomes %s", (message, code: LLMErrorCode) => {
    expect(mapLlamaError(new Error(message)).code).toBe(code)
  })
})

describe("createLLM", () => {
  test("llama returns LlamaRnLLM", () => {
    expect(createLLM("llama")).toBeInstanceOf(LlamaRnLLM)
  })
})
