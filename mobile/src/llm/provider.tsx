import { FakeLLM } from "@framework/llm/fake"
import { LlamaRnLLM } from "@framework/llm/llama-rn"
import { type LLM, LLMError, type ModelRef } from "@framework/llm/types"
import { createContext, type ReactNode, use, useEffect, useState } from "react"

const FAKE_MODEL: ModelRef = { id: "fake", uri: "fake://model" }

export function createLLM(mode = process.env.EXPO_PUBLIC_LLM ?? "fake"): LLM {
  if (mode === "fake") {
    return new FakeLLM({
      tokenDelayMs: 40,
      responses: [
        {
          match: /hello|hi\b/i,
          tokens: [
            "Hello",
            "!",
            " I",
            " am",
            " the",
            " on-device",
            " assistant",
            ".",
          ],
        },
      ],
      defaultTokens: [
        "This",
        " is",
        " a",
        " scripted",
        " reply",
        " from",
        " FakeLLM",
        ".",
      ],
    })
  }
  if (mode === "llama") {
    return new LlamaRnLLM()
  }
  throw new LLMError("RUNTIME", `Unknown EXPO_PUBLIC_LLM "${mode}"`)
}

const LLMContext = createContext<LLM | null>(null)

export function LLMProvider({
  children,
  llm,
}: {
  children: ReactNode
  llm?: LLM
}) {
  const [instance] = useState(() => llm ?? createLLM())

  useEffect(() => {
    instance.load(FAKE_MODEL).catch(() => undefined)
    return () => {
      instance.unload().catch(() => undefined)
    }
  }, [instance])

  return <LLMContext value={instance}>{children}</LLMContext>
}

export function useLLM(): LLM {
  const llm = use(LLMContext)
  if (!llm) throw new Error("useLLM must be used inside LLMProvider")
  return llm
}
