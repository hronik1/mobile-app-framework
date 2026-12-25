import { afterAll, describe, test } from "bun:test";
import { runLLMContractTests } from "../../../mobile/src/llm/contract";
import { LlamaCppHostLLM } from "./llama-cpp-host";
import { resolveModel, SMOKE_MODEL_ID } from "./model-cache";

if (process.env.MAF_LLM_REAL === "1") {
	const resolved = await resolveModel(SMOKE_MODEL_ID);
	const llm = new LlamaCppHostLLM();

	afterAll(async () => {
		await llm.unload();
	});

	runLLMContractTests("LlamaCppHostLLM real", () => ({
		llm,
		model: { id: resolved.id, uri: resolved.path },
		prompt: "List the numbers from 1 to 200, one per line.",
	}));
} else {
	describe("LlamaCppHostLLM real", () => {
		test.skip("runs only from ./verify llm --real", () => {});
	});
}
