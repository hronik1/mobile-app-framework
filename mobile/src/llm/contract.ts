import { describe, expect, test } from "bun:test"

import { type LLM, LLMError, type ModelRef, type Token } from "./types"

export type LLMContractSetup = {
  llm: LLM
  model: ModelRef
  prompt?: string
}

const MODEL: ModelRef = { id: "contract", uri: "memory://contract" }

async function collect(tokens: AsyncIterable<Token>): Promise<string> {
  let text = ""
  for await (const token of tokens) text += token.text
  return text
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

async function loaded(
  create: () => LLMContractSetup | Promise<LLMContractSetup>,
) {
  const setup = await create()
  await setup.llm.load(setup.model ?? MODEL)
  return { llm: setup.llm, prompt: setup.prompt ?? "contract prompt" }
}

export function runLLMContractTests(
  suiteName: string,
  create: () => LLMContractSetup | Promise<LLMContractSetup>,
): void {
  describe(`${suiteName} contract`, () => {
    test("generate does no work and throws nothing until the first next", async () => {
      const { llm } = await create()
      let iterable: AsyncIterable<Token> | undefined
      expect(() => {
        iterable = llm.generate("x", { grammar: "g", jsonSchema: {} })
      }).not.toThrow()
      const iterator = iterable?.[Symbol.asyncIterator]()
      expect(await codeOf(iterator?.next() ?? Promise.resolve())).toBe(
        "RUNTIME",
      )
    })

    test("the first next before load rejects with NOT_LOADED", async () => {
      const { llm, prompt } = await create()
      const iterator = llm
        .generate(prompt ?? "contract prompt")
        [Symbol.asyncIterator]()
      expect(await codeOf(iterator.next())).toBe("NOT_LOADED")
    })

    test("the first next after unload rejects with NOT_LOADED", async () => {
      const { llm, prompt } = await loaded(create)
      await llm.unload()
      const iterator = llm.generate(prompt)[Symbol.asyncIterator]()
      expect(await codeOf(iterator.next())).toBe("NOT_LOADED")
    })

    test("aborting signal rejects with ABORTED and frees the slot", async () => {
      const { llm, prompt } = await loaded(create)
      const controller = new AbortController()
      const iterator = llm
        .generate(prompt, { signal: controller.signal })
        [Symbol.asyncIterator]()
      const first = await iterator.next()
      expect(first.done).toBe(false)
      controller.abort()
      expect(await codeOf(iterator.next())).toBe("ABORTED")
      expect((await collect(llm.generate(prompt))).length).toBeGreaterThan(0)
    })

    test("an already aborted signal rejects with ABORTED on the first next", async () => {
      const { llm, prompt } = await loaded(create)
      const iterator = llm
        .generate(prompt, { signal: AbortSignal.abort() })
        [Symbol.asyncIterator]()
      expect(await codeOf(iterator.next())).toBe("ABORTED")
    })

    test("unload during generate aborts the active generation", async () => {
      const { llm, prompt } = await loaded(create)
      const iterator = llm.generate(prompt)[Symbol.asyncIterator]()
      expect((await iterator.next()).done).toBe(false)
      await llm.unload()
      expect(await codeOf(iterator.next())).toBe("ABORTED")
      expect(
        await codeOf(llm.generate(prompt)[Symbol.asyncIterator]().next()),
      ).toBe("NOT_LOADED")
    })

    test("a second generation rejects with BUSY on its first next", async () => {
      const { llm, prompt } = await loaded(create)
      const first = llm.generate(prompt)[Symbol.asyncIterator]()
      expect((await first.next()).done).toBe(false)
      const second = llm.generate(prompt)[Symbol.asyncIterator]()
      expect(await codeOf(second.next())).toBe("BUSY")
      expect(await codeOf(second.next())).toBe("BUSY")
      await first.return?.()
      expect((await collect(llm.generate(prompt))).length).toBeGreaterThan(0)
    })

    test("return frees the model for the next generation", async () => {
      const { llm, prompt } = await loaded(create)
      const iterator = llm.generate(prompt)[Symbol.asyncIterator]()
      expect((await iterator.next()).done).toBe(false)
      await iterator.return?.()
      expect((await collect(llm.generate(prompt))).length).toBeGreaterThan(0)
    })

    test("break in for await frees the model", async () => {
      const { llm, prompt } = await loaded(create)
      for await (const _token of llm.generate(prompt)) break
      expect((await collect(llm.generate(prompt))).length).toBeGreaterThan(0)
    })

    test("idle timeout rejects with IDLE_TIMEOUT and frees the model", async () => {
      const { llm, prompt } = await loaded(create)
      const iterator = llm
        .generate(prompt, { idleTimeoutMs: 20 })
        [Symbol.asyncIterator]()
      expect((await iterator.next()).done).toBe(false)
      await Bun.sleep(60)
      expect(await codeOf(iterator.next())).toBe("IDLE_TIMEOUT")
      expect((await collect(llm.generate(prompt))).length).toBeGreaterThan(0)
    })

    test("grammar and jsonSchema together reject with RUNTIME", async () => {
      const { llm, prompt } = await loaded(create)
      const iterator = llm
        .generate(prompt, {
          grammar: 'root ::= "a"',
          jsonSchema: { type: "string" },
        })
        [Symbol.asyncIterator]()
      expect(await codeOf(iterator.next())).toBe("RUNTIME")
    })

    test.each([0, -1, 1.5])(
      "maxTokens %p rejects with RUNTIME",
      async (maxTokens) => {
        const { llm, prompt } = await loaded(create)
        const iterator = llm
          .generate(prompt, { maxTokens })
          [Symbol.asyncIterator]()
        expect(await codeOf(iterator.next())).toBe("RUNTIME")
      },
    )

    test.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
      "idleTimeoutMs %p rejects with RUNTIME",
      async (idleTimeoutMs) => {
        const { llm, prompt } = await loaded(create)
        const iterator = llm
          .generate(prompt, { idleTimeoutMs })
          [Symbol.asyncIterator]()
        expect(await codeOf(iterator.next())).toBe("RUNTIME")
      },
    )
  })
}
