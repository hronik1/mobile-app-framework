import { runLLMContractTests } from "./contract"
import { FakeLLM } from "./fake"

runLLMContractTests("FakeLLM", () => ({
  llm: new FakeLLM({
    responses: [{ match: "contract", tokens: ["one", " two", " three"] }],
  }),
  model: { id: "fake", uri: "memory://fake" },
  prompt: "contract prompt",
}))
