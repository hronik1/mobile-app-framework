import { describe, expect, test } from "bun:test"

import { runLLMContractTests } from "../../src/llm/contract"
import { FakeLLM } from "../../src/llm/fake"
import { LLMError, type LLMErrorCode, type Token } from "../../src/llm/types"

const model = { id: "fake", uri: "memory://fake" }

runLLMContractTests("FakeLLM", () => ({
  llm: new FakeLLM({
    responses: [{ match: "contract", tokens: ["one", " two", " three"] }],
  }),
  model,
  prompt: "contract prompt",
}))

async function collect(tokens: AsyncIterable<Token>): Promise<Token[]> {
  const out: Token[] = []
  for await (const token of tokens) out.push(token)
  return out
}

async function loaded(options: ConstructorParameters<typeof FakeLLM>[0] = {}) {
  const llm = new FakeLLM(options)
  await llm.load(model)
  return llm
}

describe("FakeLLM", () => {
  test("returns the first response whose prompt matches", async () => {
    const llm = await loaded({
      responses: [
        { match: "hello", tokens: ["hi"] },
        { match: /count/, tokens: ["1", "2"] },
      ],
      defaultTokens: ["fallback"],
    })
    expect(
      (await collect(llm.generate("say hello"))).map((t) => t.text),
    ).toEqual(["hi"])
    expect(
      (await collect(llm.generate("count please"))).map((t) => t.text),
    ).toEqual(["1", "2"])
    expect((await collect(llm.generate("other"))).map((t) => t.text)).toEqual([
      "fallback",
    ])
  })

  test("matches a global regex the same way on every call", async () => {
    const llm = await loaded({
      responses: [{ match: /hello/g, tokens: ["hit"] }],
      defaultTokens: ["miss"],
    })
    for (let i = 0; i < 3; i++) {
      expect((await collect(llm.generate("hello"))).map((t) => t.text)).toEqual(
        ["hit"],
      )
    }
  })

  test("return during a pending next ends that read without a token", async () => {
    const llm = await loaded({ defaultTokens: ["a", "b"], tokenDelayMs: 40 })
    const iterator = llm.generate("x")[Symbol.asyncIterator]()
    const pending = iterator.next()
    await Bun.sleep(5)
    await iterator.return?.()
    expect(await pending).toEqual({ done: true, value: undefined })
    expect((await collect(llm.generate("x"))).length).toBe(2)
  })

  test("numbers tokens from zero", async () => {
    const llm = await loaded({ defaultTokens: ["a", "b"] })
    expect(await collect(llm.generate("x"))).toEqual([
      { text: "a", index: 0 },
      { text: "b", index: 1 },
    ])
  })

  test("stops after maxTokens", async () => {
    const llm = await loaded({ defaultTokens: ["a", "b", "c", "d"] })
    expect(
      (await collect(llm.generate("x", { maxTokens: 2 }))).map((t) => t.text),
    ).toEqual(["a", "b"])
  })

  test("stops before a stop sequence that spans tokens", async () => {
    const llm = await loaded({
      defaultTokens: ["Hello", " wor", "ld<|", "end|>", "ignored"],
    })
    const text = (await collect(llm.generate("x", { stop: ["<|end|>"] })))
      .map((t) => t.text)
      .join("")
    expect(text).toBe("Hello world")
  })

  test("drops tokens after a stop sequence that ends inside a token", async () => {
    const llm = await loaded({
      defaultTokens: ["foo<|end|>", "bar"],
    })
    const iterator = llm
      .generate("x", { stop: ["<|end|>"] })
      [Symbol.asyncIterator]()
    expect(await iterator.next()).toEqual({
      done: false,
      value: { text: "foo", index: 0 },
    })
    expect(await iterator.next()).toEqual({ done: true, value: undefined })
    expect((await collect(llm.generate("x"))).map((t) => t.text)).toEqual([
      "foo<|end|>",
      "bar",
    ])
  })

  test("a second next after IDLE_TIMEOUT ends the generation", async () => {
    const llm = await loaded({ defaultTokens: ["a", "b"] })
    const iterator = llm
      .generate("x", { idleTimeoutMs: 20 })
      [Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)
    await Bun.sleep(60)
    await expect(iterator.next()).rejects.toMatchObject({
      code: "IDLE_TIMEOUT",
    })
    expect(await iterator.next()).toEqual({ done: true, value: undefined })
  })

  test("return resolves a next that is waiting on a long token delay", async () => {
    const llm = await loaded({ defaultTokens: ["a", "b"], tokenDelayMs: 5000 })
    const iterator = llm.generate("x")[Symbol.asyncIterator]()
    const pending = iterator.next()
    await Bun.sleep(5)
    const started = performance.now()
    await iterator.return?.()
    expect(await pending).toEqual({ done: true, value: undefined })
    expect(performance.now() - started).toBeLessThan(200)
  })

  test("waits tokenDelayMs before each token", async () => {
    const llm = await loaded({ defaultTokens: ["a", "b"], tokenDelayMs: 40 })
    const started = performance.now()
    await collect(llm.generate("x"))
    expect(performance.now() - started).toBeGreaterThanOrEqual(70)
  })

  test("abort during a token delay rejects within one token", async () => {
    const llm = await loaded({
      defaultTokens: ["a", "b", "c"],
      tokenDelayMs: 200,
    })
    const controller = new AbortController()
    const iterator = llm
      .generate("x", { signal: controller.signal })
      [Symbol.asyncIterator]()
    expect((await iterator.next()).value).toEqual({ text: "a", index: 0 })
    const pending = iterator.next()
    const started = performance.now()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: "ABORTED" })
    expect(performance.now() - started).toBeLessThan(150)
    expect((await collect(llm.generate("x", { maxTokens: 1 }))).length).toBe(1)
  })

  test("load rejects with the injected load error and stays unloaded", async () => {
    const llm = new FakeLLM({ loadError: "MODEL_NOT_FOUND" })
    await expect(llm.load(model)).rejects.toMatchObject({
      code: "MODEL_NOT_FOUND",
    })
    await expect(
      llm.generate("x")[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      code: "NOT_LOADED",
    })
  })

  const codes: LLMErrorCode[] = [
    "MODEL_NOT_FOUND",
    "MODEL_LOAD_FAILED",
    "NOT_LOADED",
    "OUT_OF_MEMORY",
    "CONTEXT_OVERFLOW",
    "ABORTED",
    "BUSY",
    "IDLE_TIMEOUT",
    "RUNTIME",
  ]

  test.each(codes)("injects %s during generate", async (code) => {
    const llm = await loaded({
      defaultTokens: ["a", "b", "c"],
      generateError: { code, afterTokens: 1 },
    })
    const iterator = llm.generate("x")[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toEqual({ text: "a", index: 0 })
    try {
      await iterator.next()
      throw new Error("expected rejection")
    } catch (error) {
      expect(error).toBeInstanceOf(LLMError)
      expect(error).toMatchObject({ code, name: "LLMError" })
    }
    const again = new FakeLLM({ defaultTokens: ["ok"] })
    await again.load(model)
    expect((await collect(again.generate("x"))).map((t) => t.text)).toEqual([
      "ok",
    ])
  })

  test("injects a generate error only when the prompt matches", async () => {
    const llm = await loaded({
      defaultTokens: ["ok"],
      generateError: { code: "OUT_OF_MEMORY", match: "boom" },
    })
    await expect(
      llm.generate("boom")[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      code: "OUT_OF_MEMORY",
    })
    expect((await collect(llm.generate("fine"))).map((t) => t.text)).toEqual([
      "ok",
    ])
  })
})
