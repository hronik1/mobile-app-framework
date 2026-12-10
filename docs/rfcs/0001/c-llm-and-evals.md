# Appendix C: LLM and evals

## On-device LLM

### Interface

All app code depends on one interface in `mobile/src/llm/` (published as `@framework/llm`).

```ts
export type ModelRef = {
	id: string;            // "qwen2.5-1.5b-instruct-q4_k_m"
	uri: string;           // local file path or download URL of the GGUF
	sha256?: string;
};

export type GenerateOptions = {
	maxTokens?: number;    // default 256
	temperature?: number;  // default 0.7. Evals force 0.
	topP?: number;
	seed?: number;         // fixed in evals and tests
	stop?: string[];
	grammar?: string;      // GBNF grammar
	jsonSchema?: object;   // JSON schema. llama.rn turns it into a grammar. Do not set both.
	signal?: AbortSignal;  // cancellation
	idleTimeoutMs?: number; // abort if the caller stops reading tokens. Default 30000.
};

export type Token = { text: string; index: number };

export type LLMErrorCode =
	| "MODEL_NOT_FOUND"
	| "MODEL_LOAD_FAILED"
	| "NOT_LOADED"
	| "OUT_OF_MEMORY"
	| "CONTEXT_OVERFLOW"
	| "ABORTED"
	| "BUSY"
	| "IDLE_TIMEOUT"
	| "RUNTIME";

export class LLMError extends Error {
	constructor(public code: LLMErrorCode, message: string, public cause?: unknown) {
		super(message);
	}
}

export interface LLM {
	load(model: ModelRef): Promise<void>;
	generate(prompt: string, opts?: GenerateOptions): AsyncIterable<Token>;
	unload(): Promise<void>;
}
```

Rules every implementation follows, checked by the contract tests:

- `generate` does no work until the caller asks for the first token. Errors surface as a rejected `next()`, not as a throw from `generate()` itself.
- The first `next()` before `load` rejects with `LLMError("NOT_LOADED")`.
- Aborting `signal` ends the iterator within one token and rejects with `LLMError("ABORTED")`.
- `unload` during `generate` aborts the generation first.
- One generation runs at a time per instance. A second generation rejects with `LLMError("BUSY")` on its first `next()`. It does not wait. A queue that waits would block forever behind a caller that dropped its iterator without calling `return()`.
- A generation ends and frees the model when the caller calls `return()`, when `signal` aborts, or when the caller reads no token for `idleTimeoutMs`. The last case rejects with `LLMError("IDLE_TIMEOUT")`. A `break` inside `for await` calls `return()`.

The app picks an implementation at startup from config (`EXPO_PUBLIC_LLM=fake|llama`).

### Implementations

| Impl | Purpose | Behavior |
| --- | --- | --- |
| `FakeLLM` | Tests, CI, simulator flows | Returns scripted responses keyed by prompt match. Fixed per-token delay. Can inject any `LLMErrorCode`. No model file. |
| `LlamaRnLLM` | Real inference on the device | Wraps llama.rn and loads a GGUF file. Maps native errors to `LLMErrorCode`. |
| `LlamaCppHostLLM` | `--real` smoke and `llm-eval` on a host | Lives in `@framework/verify`, not in the app. Runs the same GGUF through llama.cpp (`llama-server`) at the llama.cpp version that the pinned llama.rn release bundles. |

llama.rn is a React Native native module. Its peer dependencies are `react` and `react-native`. It does not run in Node on a host machine, so host checks use llama.cpp directly. Both runtimes use the same llama.cpp code at the same version, so host scores track device scores. The on-device spot check in the eval section catches drift between the two.

### Why the fake exists

A real model returns different text across runs, needs a multi-GB download, and is slow on CI runners and simulators without a GPU. `FakeLLM` makes everything above the LLM deterministic and fast to test: UI flows, streaming, cancellation, error handling, and prompt assembly. The real runtime gets its own opt-in smoke test (`./verify llm --real`), which runs the contract tests against `LlamaCppHostLLM` with a small model.

## LLM quality evaluation

### What "good" means here

"Good" becomes a number only after someone writes down what correct means for every case of a task. The framework cannot invent that. It makes you write it down per task, then turns it into numbers. The number is always the pass rate on your cases against your definition of correct.

### Pieces

1. **Cases.** `evals/<task>/cases.jsonl` holds 50 to 200 rows. Each row has an `input` and either an `expected` value or a `rubric`. Seed the rows from real or realistic inputs.
2. **Scorer.** `evals/<task>/scorer.ts` exports one plain function per check. Each returns a score from 0 to 1 for one case. Plain functions make scores reproducible.
3. **Per-check pass rates.** The report shows each check on its own, for example `schema 98%, title 91%, due 74%`, not one blended number.
4. **Ship threshold.** Each task sets a bar per check in `evals/<task>/thresholds.json`, for example `due >= 0.85`. A run below the bar exits 3.
5. **Regression gate.** `evals/<task>/baseline.json` is checked in. A swap of model, quantization, or prompt fails if any check drops more than 2 points below the baseline. You update the baseline in the same PR as the swap, with the report attached.
6. **Noise control.** Evals run at temperature 0 with a fixed seed. Case count sets resolution: at 100 cases, one case is 1 point, so a gate that fails on a drop of more than 2 points fails when three or more cases flip. Below 50 cases, one flip moves the score by more than the gate. Use at least 100 cases for any task with a gate.

### Worked example: `todo-extract`

The task turns a sentence into a todo.

```json
{"input": "remind me to call mom friday at 5", "expected": {"title": "call mom", "due": "fri 17:00"}}
```

| Check | Scorer | Passes when |
| --- | --- | --- |
| `schema` | JSON parse, then schema validation | Output is valid JSON matching `{title: string, due: string \| null}` |
| `title` | Normalized match (lowercase, trim, strip articles) | Normalized `title` equals the expected title |
| `due` | Parse to a weekday and time | Parsed `due` equals the expected value |

A run prints:

```
llm-eval todo-extract  model=qwen2.5-1.5b-q4_k_m  cases=120
  schema  0.98  (bar 0.95, baseline 0.98)  ok
  title   0.91  (bar 0.85, baseline 0.90)  ok
  due     0.74  (bar 0.85, baseline 0.77)  FAIL below bar, -3.0 vs baseline
```

### Open-ended tasks

Tasks like "summarize this" have no single correct output. Their rubric is a list of yes/no questions: "Does it mention the deadline?", "Is it under 60 words?", "Does it invent any fact?". Code answers each question it can, such as word count. A larger judge model answers the rest. Before anyone trusts the judge, a person scores about 30 samples by hand. If the judge agrees with the person on fewer than 90% of answers, the judge's questions do not count toward the gate until the rubric is fixed.

### Per-model report

Evals run on a host through `LlamaCppHostLLM`. Each run writes `verify-out/llm-eval/<model>.json` and `.md` with:

- the pass rate per task and per check,
- tokens per second and time to first token,
- peak memory,
- model file size,
- model id, quantization, prompt version, seed, and git sha.

### On-device spot check

Host numbers do not prove phone speed. A Maestro flow runs about five fixed prompts inside the app on a simulator or device with `LlamaRnLLM`. It checks that the model loads, streams, and stays under the app's budgets for time to first token, tokens per second, and peak memory. Budgets live in app config.

### What this does not prove

- It does not prove the model is good for your product. It proves the score on your cases did not drop.
- It does not cover inputs that the cases do not represent.
- A judge model passing calibration on 30 samples can still be wrong in ways the samples missed.
- Simulator numbers are not phone numbers. Budgets need a real-device run before release.
- Host scores come from llama.cpp, not llama.rn. They match device scores only while both run the same llama.cpp version.
