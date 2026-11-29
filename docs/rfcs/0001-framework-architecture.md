# RFC 0001: Mobile app framework architecture

| Field | Value |
| --- | --- |
| Status | Draft, for review by Brent |
| Base | `fastapi/full-stack-fastapi-template` at `f8c6c147` (local commit `d3f331e`) |
| Date | 2026-11-29 |

## Summary

This repo becomes a framework for mobile apps with an on-device LLM. It keeps the template's FastAPI backend and React web client. It adds an Expo mobile app, one LLM interface with a fake and a real runtime, a Postgres outbox with a worker, and one `./verify` command per layer. Apps built on it take framework updates through versioned packages for runtime code and `copier update` for the scaffold they own.

## Goals

- Start a new app with a working backend, web client, mobile client, auth, and async jobs.
- Run an LLM on the device behind one interface that tests can replace.
- Prove each layer works with one command whose output goes into the PR.
- Measure LLM quality as numbers per task, and fail a model swap that makes them worse.
- Let apps on older framework versions upgrade with a defined, verified path.

## Non-goals

- Publishing to the App Store or Play Store.
- Building any specific app. The repo ships one example app to exercise the framework.
- Calling an LLM from the backend. This RFC covers on-device inference only.
- Building Temporal or Conductor integration. The async interface leaves room for them.
- Publishing packages to npm or PyPI. That needs Brent's approval first.

## Repo layout

```
mobile-app-framework/
├── backend/                 # FastAPI, SQLModel, Postgres, uv, pytest (close to upstream)
│   └── app/
│       ├── events.py        # event types and @handler functions for this app
│       └── worker.py        # worker entry point: imports handlers, runs the loop
├── frontend/                # template React/Vite web client, trimmed, Playwright tests
├── mobile/                  # Expo dev build, TypeScript, expo-router
│   ├── app/                 # expo-router routes
│   ├── src/client/          # generated hey-api client (do not edit)
│   ├── src/llm/             # LLM interface, FakeLLM, LlamaRnLLM
│   └── .maestro/            # Maestro flows
├── packages/
│   ├── framework-core/      # Python: outbox tables, publish(), @handler, worker loop
│   ├── llm/                 # @framework/llm
│   ├── react-email/         # upstream email templates (unchanged)
│   └── verify/              # @framework/verify: runner, output format, api checks, host LLM
├── evals/
│   └── todo-extract/        # cases.jsonl, scorer.ts, baseline.json
├── verify                   # entry point script
├── copier.yml               # scaffold template config
├── scripts/generate-client.sh
└── docs/rfcs/
```

## Backend

The backend stays close to upstream: FastAPI, SQLModel, Postgres, Alembic, uv, and pytest. Small diffs make upstream fixes cheap to pull. Framework code that the backend needs lives in `packages/framework-core` and is imported, not pasted into `backend/app`. The root `pyproject.toml` adds `packages/framework-core` to `[tool.uv.workspace].members`, next to `backend`. The root `package.json` adds `mobile` to `workspaces`, next to `frontend` and `packages/*`.

## Clients

### Mobile

The mobile app is an Expo dev build in TypeScript with expo-router. It needs a dev build, not Expo Go, because llama.rn is a native module. The app calls the backend only through the generated hey-api client. `scripts/generate-client.sh` already dumps `openapi.json` and runs `@hey-api/openapi-ts` for `frontend/`. It gets extended to emit into `mobile/src/client/` too. A CI check fails if either generated client differs from the committed one.

### Web

The template's React/Vite frontend stays, trimmed to login, sign-up, password reset, user settings, items, and the admin view. Items stay because `./verify api` and `./verify e2e` use them as the example resource. Trimming removes the upstream branding, the deploy config, and any page the example app does not use. `./verify web` runs its Playwright suite.

Reasons to keep it: it already uses the generated client, it already has e2e tests, and a second client shows that the API is not shaped around mobile screens. It is also a debug and admin view of backend data.

The cost: every API change must keep two clients and one more verify layer green. If an app never ships web, it deletes `frontend/`. Copier asks this at generation time.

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

A real model returns different text across runs, needs a download of several GB, and is slow on CI runners and simulators without a GPU. Tests that use it are flaky or skip the LLM. `FakeLLM` makes everything above the LLM deterministic and fast to test: UI flows, streaming, cancellation, error handling, and prompt assembly. The real runtime gets its own opt-in smoke test (`./verify llm --real`), which runs the contract tests against `LlamaCppHostLLM` with a small model.

## Async: Postgres outbox and worker

### Design

A domain change and its event are written in the same transaction, so an event exists only if the change committed. This is the transactional outbox pattern. A separate `worker` service in compose reads the outbox and runs handlers. It uses the backend image with the command `python -m app.worker`, so it imports the same handler modules as the API.

### Tables

```sql
CREATE TABLE outbox (
	id            uuid PRIMARY KEY,
	type          text        NOT NULL,
	payload       jsonb       NOT NULL,
	status        text        NOT NULL DEFAULT 'pending',  -- pending | processing | done
	attempts      int         NOT NULL DEFAULT 0,
	available_at  timestamptz NOT NULL DEFAULT now(),
	locked_until  timestamptz,
	last_error    text,
	created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_ready ON outbox (available_at) WHERE status = 'pending';

CREATE TABLE outbox_dead_letter (
	id           uuid PRIMARY KEY,           -- same id as the outbox row
	type         text        NOT NULL,
	payload      jsonb       NOT NULL,
	attempts     int         NOT NULL,
	last_error   text        NOT NULL,
	failed_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE processed_event (
	event_id     uuid NOT NULL,
	handler      text NOT NULL,
	processed_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (event_id, handler)
);
```

### Python interface

```python
from framework_core.async_ import Event, event_type, publish, handler

event_type("item.created", max_attempts=8)

# In a request, inside the same session as the domain write:
def create_item(session: Session, item_in: ItemCreate) -> Item:
	item = Item.model_validate(item_in)
	session.add(item)
	publish(session, Event(type="item.created", payload={"item_id": str(item.id)}))
	session.commit()
	return item

# In a handler module that the worker imports:
@handler("item.created")
def index_item(event: Event, session: Session) -> None:
	...
```

### Worker loop

1. Claim a batch: `SELECT ... FROM outbox WHERE status = 'pending' AND available_at <= now() ORDER BY available_at LIMIT :n FOR UPDATE SKIP LOCKED`, then set `status = 'processing'` and `locked_until = now() + lease`. `SKIP LOCKED` lets several workers run without taking the same row. The default lease is 60 seconds.
2. For each handler of the event type, skip it if `(event_id, handler)` is in `processed_event`. Otherwise run it and insert into `processed_event` in the same transaction as its database writes. The insert has no `ON CONFLICT` clause, so a second worker that runs the same handler fails on the primary key and rolls back its writes.
3. While handlers run, the worker extends `locked_until` every `lease / 3`.
4. On success, set `status = 'done'`.
5. On failure, set `status = 'pending'`, increment `attempts`, store `last_error`, and set `available_at = now() + backoff`. Backoff is exponential with jitter, capped at 1 hour. Handlers that already succeeded stay recorded in `processed_event` and do not run again.
6. When `attempts` reaches the `max_attempts` of the event type, move the row to `outbox_dead_letter`. Retry limits belong to the event type, not to a handler, because `attempts` counts retries of the whole row.
7. A reaper sets `processing` rows whose `locked_until` passed back to `pending`. This covers a worker that crashed mid-batch.

What the outbox guarantees:

- Database writes in a handler happen once per event and handler. Step 2 enforces this.
- Calls to outside systems happen at least once. If a lease expires while a handler is still running, the reaper requeues the row and a second worker calls the outside system again. Handlers must pass the event id as an idempotency key.
- Events are not ordered. Two workers can process `item.created` and `item.deleted` for the same item at the same time, and either can finish first. Handlers must tolerate any order, for example by reading current state instead of trusting the payload.

### Later transports

Call sites see only `publish()` and `@handler`. A later RFC can replace the outbox poller with a general queue, or route some event types to Temporal or Conductor workflows, without changing call sites. Neither is built now.

## Verification

### Entry point

```
./verify {backend|api|async|llm|llm-eval|web|mobile|e2e|all} [--real] [--json]
```

| Layer | What runs | Needs |
| --- | --- | --- |
| `backend` | pytest in `backend/` | Postgres from compose |
| `api` | TS script in `packages/verify` that drives the generated client against a live compose stack: sign up, log in, CRUD an item, check error shapes | compose |
| `async` | Publishes events and runs two workers. Asserts that each handler's database writes happened once, a failing handler retried with backoff and returned to `pending`, a handler that always fails landed in `outbox_dead_letter`, and an expired lease did not double the database writes | compose |
| `llm` | Contract tests against `FakeLLM`. With `--real`, also against `LlamaCppHostLLM` | Node. `--real` needs `llama-server` and the model file |
| `llm-eval` | Eval suite on `LlamaCppHostLLM` (see the next section) | `llama-server`, model file |
| `web` | The template's Playwright suite | compose, browsers |
| `mobile` | Maestro flows on a simulator with `FakeLLM` | Simulator, dev build |
| `e2e` | compose up, app on simulator against it, Maestro flow, then asserts backend state. It reads the item through the generated client and reads the outbox row with `docker compose exec db psql`, because no API route exposes the outbox | compose, simulator |
| `all` | Every layer above except `llm-eval` and `--real` | Everything |

### Output and exit codes

Every layer prints the same short summary. You paste it into the PR as proof.

```
verify api      PASS  14/14  8.2s
verify async    FAIL   5/6   3.1s
  ✗ dead_letter_after_max_attempts: expected 1 row in outbox_dead_letter, got 0
verify llm      PASS  22/22  1.4s
---
verify all      FAIL  1 of 3 layers failed  12.7s  (sha d3f331e)
```

| Exit code | Meaning |
| --- | --- |
| 0 | All checks passed |
| 1 | At least one check failed |
| 2 | Setup error: missing dependency, compose did not start, no simulator |
| 3 | Eval regression or ship threshold missed (`llm-eval` only) |

`./verify all` exits 2 if any layer had a setup error, otherwise 1 if any check failed, otherwise 0.

`--json` writes the same result to `verify-out/<layer>.json` for CI.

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

## CI

GitHub Actions.

| Job | Trigger | Runner |
| --- | --- | --- |
| `backend`, `api`, `async`, `llm` (fake), `web` | Every PR | `ubuntu-latest` |
| Generated client up to date | Every PR | `ubuntu-latest` |
| `mobile`, `e2e` | Every PR | `macos-latest` |
| `llm --real`, `llm-eval` | Manual and nightly | Self-hosted or macOS, with cached model |

Remove these upstream workflows: `deploy.yml`, `deploy-docker-compose.yml`, `create-draft-release.yml`, `prepare-release.yml`, `issue-manager.yml`, `add-to-project.yml`, `smokeshow.yml`, `detect-conflicts.yml`, and `guard-dependencies.yml`. The last one gates dependency PRs on membership in the upstream org. Fold `test-backend.yml`, `playwright.yml`, and `test-docker-compose.yml` into jobs that call `./verify`. Keep `zizmor.yml`. Keep `pre-commit.yml` without its auto-push step, which needs the upstream `tiangolo/pr-push` app. Upstream workflows trigger on pushes to `master`. Retarget every kept workflow to `main`.

## Upgrades for apps on older framework versions

### Options considered

| Option | How apps upgrade | Strengths | Weaknesses |
| --- | --- | --- | --- |
| Copier only | `copier update` 3-way merges template changes into the app | One mechanism. Covers every file. | Runtime code lives in every app, so every fix becomes a merge, and conflicts grow as apps diverge. |
| Packages only | Bump versions of framework packages | Clean semver upgrades. No merges for runtime code. | Compose files, CI, app screens, and config are not packages, so they drift with no upgrade path. |
| Hybrid (chosen) | Bump packages for runtime code. `copier update` for the scaffold. | Most fixes are a version bump. The scaffold still gets a merge path. | Two mechanisms to document and test. |

### Decision: hybrid

**Packages.** Stable runtime code ships as versioned packages with semver and a changelog:

| Package | Contents |
| --- | --- |
| `framework-core` (Python) | Outbox, `publish`, `@handler`, worker loop, shared backend helpers |
| `@framework/llm` | `LLM` interface, `FakeLLM`, `LlamaRnLLM`, contract tests |
| `@framework/verify` | `./verify` runner, output format, api checks, eval runner and scorer helpers |

Publishing to npm or PyPI does not happen without Brent's approval. Until then, apps consume packages through git tags (`git+https://...@framework-core-v0.3.0`) and workspace refs in the example app.

**Scaffold.** Files the app owns come from a copier template: app screens, models, compose files, CI workflows, and config. Apps run `copier update` to pull scaffold changes as a 3-way merge. When a major version breaks app code, the release ships a codemod (Python `libcst` or JS `jscodeshift`) and an upgrade guide.

**Release gate.** Every framework release runs `./verify all` on the example app, after both a fresh `copier copy` and a `copier update` from the previous minor version. A release that fails either path does not ship. Each major version gets an upgrade guide in `docs/upgrades/`.

## PR stack

Each PR includes its `./verify` output as proof. The stack lands together through rebase-merge.

| # | PR | Proof in PR |
| --- | --- | --- |
| 1 | Trim template: drop deploy and upstream-only CI, keep web | Existing backend and Playwright tests pass |
| 2 | `./verify` entry point, `backend` and `api` layers | `./verify backend`, `./verify api` |
| 3 | Outbox, worker service, `./verify async` | `./verify async` |
| 4 | Expo shell, generated client into `mobile/`, login | App logs in on simulator (screenshot), client diff check |
| 5 | `LLM` interface, `FakeLLM`, `./verify llm` | `./verify llm` |
| 6 | llama.rn runtime, `LlamaCppHostLLM`, smoke test, `llm-eval` with `todo-extract` | `./verify llm --real`, eval report |
| 7 | Maestro flows, `./verify mobile` and `./verify e2e` | `./verify mobile`, `./verify e2e` |
| 8 | CI workflows | Green Actions run on the PR |
| 9 | Packages, copier template, upgrade path | `copier copy` and `copier update` followed by `./verify all` |

## Open questions

1. **Model distribution.** Bundle the GGUF in the app, or download it on first launch? Downloads keep the binary small but need hosting, resume, checksum checks, and a no-network state.
2. **First simulator platform.** iOS or Android first for `mobile` and `e2e` in CI? iOS needs macOS runners. Android emulators run on Linux with KVM and cost less.
3. **macOS runner cost.** macOS minutes cost about 10 times Linux minutes on GitHub-hosted runners. Run `mobile` and `e2e` on every PR, or only on PRs that touch `mobile/` plus nightly?
4. **Default eval model.** Which small GGUF is the default for the example app and the baseline?
5. **Host and device drift.** How far may host eval scores and on-device spot-check scores differ before a run fails? This depends on how closely `llama-server` can track the llama.cpp version inside llama.rn.
6. **Event ordering.** Do example-app events need per-entity order? If so, add an `ordering_key` column and claim only the oldest pending row per key. That costs throughput.
7. **Copier template location.** The repo root is the example app, but `copier update` needs a template with Jinja files and `copier.yml`. Option A: keep the template in `template/` (`_subdirectory`) and render the example app from it in CI. Option B: make the root the template and accept Jinja markers in example-app files.
8. **Package names.** `framework-core` and `@framework/*` are placeholders. Pick a real name before any tag ships.

## Risks

| Risk | Mitigation |
| --- | --- |
| llama.rn breaks on Expo SDK or React Native upgrades | Pin versions. The `--real` smoke test runs nightly. Only `LlamaRnLLM` depends on llama.rn, so a runtime swap stays local. |
| Simulator jobs are slow and flaky | Use `FakeLLM` in all simulator flows. Retry Maestro flows once and report the retry. |
| Two clients slow down API changes | Generated clients and the diff check catch drift at PR time. Apps can drop `frontend/`. |
| Eval sets too small to gate on | The runner warns below 100 cases when a gate is set. |
| Judge model is miscalibrated | Calibration against human scores is required before judge questions count. |
| Copier merges conflict in apps that diverged a lot | Move code that keeps conflicting into a package. Codemods handle breaking changes. |
| Outbox table grows without bound | A worker job deletes `done` rows after a retention window, 7 days by default. |
| Upstream template moves on | Backend stays close to upstream. Pull upstream fixes per release. |
