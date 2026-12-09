# RFC 0001: Mobile app framework architecture

| Field | Value |
| --- | --- |
| Status | Draft, for review by Brent |
| Base | `fastapi/full-stack-fastapi-template` at `f8c6c147` (local commit `d3f331e`) |
| Date | 2026-11-29 |

## Summary

This repo becomes a framework for mobile apps with an on-device LLM. It keeps the template's FastAPI backend and React web client. It adds an Expo app, an LLM interface with fake and real runtimes, a Postgres outbox with a worker, shared design tokens, and one `./verify` command per layer. Apps take framework updates through versioned packages and `copier update`.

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
- Picking a cloud provider. The deployment design stays provider-agnostic.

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
│   ├── src/ui/              # base components built on @framework/tokens
│   └── .maestro/            # Maestro flows
├── packages/
│   ├── framework-core/      # Python: outbox tables, publish(), @handler, worker loop
│   ├── llm/                 # @framework/llm
│   ├── react-email/         # upstream email templates (unchanged)
│   ├── tokens/              # @framework/tokens: one source, CSS and React Native outputs
│   └── verify/              # @framework/verify: runner, output format, api checks, host LLM
├── evals/
│   └── todo-extract/        # cases.jsonl, scorer.ts, baseline.json
├── verify/
│   ├── api/                 # app-owned API checks, one file per resource
│   └── contracts/           # openapi.json and client snapshots per mobile release
├── verify                   # entry point script
├── deploy/
│   ├── chart/               # Helm chart: backend, worker, prestart Job, Postgres, ingress
│   ├── values/              # ci.yaml, staging.yaml, prod.yaml
│   └── terraform/           # VM, DNS, firewall. cloud-init installs k3s.
├── copier.yml               # scaffold template config
├── .env.example             # committed. .env is generated and gitignored.
├── scripts/                 # generate-client.sh, new-resource, init-env
└── docs/rfcs/
```

## Backend

The backend stays close to upstream: FastAPI, SQLModel, Postgres, Alembic, uv, and pytest. Small diffs make upstream fixes cheap to pull. Framework code that the backend needs lives in `packages/framework-core` and is imported, not pasted into `backend/app`. The root `pyproject.toml` adds `packages/framework-core` to `[tool.uv.workspace].members`, next to `backend`. The root `package.json` adds `mobile` to `workspaces`, next to `frontend` and `packages/*`.

### Database provisioning

Today the template migrates only when someone runs `backend/scripts/prestart.sh`. That script runs `alembic upgrade head`, then `python app/initial_data.py`, which creates `FIRST_SUPERUSER`. `compose.yml` has no service that calls it, and the backend image's `CMD` is `fastapi run`. `scripts/test.sh` calls it through `docker compose run --rm backend bash scripts/prestart.sh`. `test-backend.yml` calls it on the host with `uv run`.

`backend/tests/conftest.py` uses the app's own engine, so pytest runs against the `app` database. At session end it deletes every `Item` and `User` row. Run locally, pytest wipes dev data.

| Environment | Database | Migrated by |
| --- | --- | --- |
| Dev | `app`, created by the `db` service (`postgres:18`, `POSTGRES_DB=app`) on a fresh `app-db-data` volume | A new `prestart` compose service: backend image, command `bash scripts/prestart.sh`. `backend` and `worker` wait for it with `condition: service_completed_successfully`. |
| Fresh dev database | `docker compose down -v` drops the volume. The next `up` recreates it. | `prestart` |
| Tests | `app_test`. `./verify backend` creates it in the `db` container if missing. | `alembic upgrade head` against `app_test`, then pytest with `DATABASE_URL` pointed there. Tests use the migration chain, not `create_all`, so every run exercises the migrations. |
| CI | Fresh `app_test` on an ephemeral compose `db` | Same as tests |
| Deployed (k3s) | In-cluster Postgres `StatefulSet`, later managed Postgres through `DATABASE_URL` | The Helm `prestart` Job (hook) runs `scripts/prestart.sh` and must finish before new backend pods roll. Expand and contract migrations depend on that order. |

## Clients

### Mobile

The mobile app is an Expo dev build in TypeScript with expo-router. It needs a dev build, not Expo Go, because llama.rn is a native module. The app calls the backend only through the generated hey-api client. `scripts/generate-client.sh` already dumps `openapi.json` and runs `@hey-api/openapi-ts` for `frontend/`. It gets extended to emit into `mobile/src/client/` too. A CI check fails if either generated client differs from the committed one.

### Web

The template's React/Vite frontend stays, trimmed to login, sign-up, password reset, user settings, items, and the admin view. Items stay because `./verify api` and `./verify e2e` use them as the example resource. Trimming removes the upstream branding, the deploy config, and any page the example app does not use. `./verify web` runs its Playwright suite.

It already uses the generated client and has e2e tests. A second client shows the API is not shaped around mobile screens, and it doubles as an admin view. The cost is two clients and one more verify layer to keep green on every API change. Apps that never ship web answer `keep_web: false` in copier.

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
./verify {backend|migrations|api|async|llm|llm-eval|web|design|mobile|e2e|scaffold|deploy|all} [--real] [--visual] [--json]
```

Pass several layers to run them in order, for example `./verify backend migrations api`.

| Layer | What runs | Needs |
| --- | --- | --- |
| `backend` | pytest in `backend/` against `app_test` | Postgres from compose |
| `migrations` | Upgrade from empty, `alembic check`, seeded upgrade, downgrade and upgrade, contract-marker lint. See [Changing an existing resource](#changing-an-existing-resource). | Postgres from compose |
| `api` | Checks in `verify/api/` drive the generated client against a live compose stack: sign up, log in, CRUD each resource, check error shapes. Repeats with each supported client snapshot, then runs `oasdiff breaking`. | compose |
| `async` | Publishes events and runs two workers. Asserts that each handler's database writes happened once, a failing handler retried with backoff and returned to `pending`, a handler that always fails landed in `outbox_dead_letter`, and an expired lease did not double the database writes | compose |
| `llm` | Contract tests against `FakeLLM`. With `--real`, also against `LlamaCppHostLLM` | Node. `--real` needs `llama-server` and the model file |
| `llm-eval` | Eval suite on `LlamaCppHostLLM` (see the next section) | `llama-server`, model file |
| `web` | The template's Playwright suite | compose, browsers |
| `design` | Token outputs match the source, contrast test, axe on web routes. `--visual` adds screenshot diffs. | Node, browsers |
| `mobile` | Maestro flows on a simulator with `FakeLLM` | Simulator, dev build |
| `e2e` | compose up, app on simulator against it, Maestro flow, then asserts backend state. It reads the item through the generated client and reads the outbox row with `docker compose exec db psql`, because no API route exposes the outbox | compose, simulator |
| `deploy` | Throwaway k3d cluster: build and load image, `helm install`, prestart Job, `/healthz`, `/readyz`, `/api/v1/meta`, API smoke through the generated client, upgrade with rolling update, teardown. See [Environments](#environments). | Docker, k3d, helm |
| `scaffold` | Runs `new-resource` for a throwaway resource, then `backend` and `api` | compose |
| `all` | Every layer above except `llm-eval`, `--real`, and `--visual` | Everything |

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
| 2 | Setup error: missing dependency, compose did not start, no simulator, k3d cluster not created |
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
| `backend`, `migrations`, `api`, `async`, `llm` (fake), `web`, `design`, `scaffold` | Every PR | `ubuntu-latest` |
| Generated client up to date | Every PR | `ubuntu-latest` |
| `mobile`, `e2e` | Every PR | `macos-latest` |
| `deploy` | PRs that touch `deploy/` or `backend/Dockerfile`, and nightly | `ubuntu-latest` |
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

## Data model workflows

### Adding a resource

The worked example adds `Note`: a title and body owned by a user. It copies the `Item` pattern in `backend/app/models.py` and `backend/app/api/routes/items.py`, with one change. Writes go through `crud.py`, so an outbox `publish` has one home. Today `routes/items.py` builds and commits `Item` inline and does not call `crud.create_item`.

Files touched:

| File | Change |
| --- | --- |
| `backend/app/models.py` | `NoteBase`, `NoteCreate`, `NoteUpdate`, `Note(table=True)`, `NotePublic`, `NotesPublic`. Add `notes` to `User` with `cascade_delete=True`. |
| `backend/app/crud.py` | `create_note`, `update_note`, `delete_note` |
| `backend/app/api/routes/notes.py` | Router with `prefix="/notes"`, `tags=["notes"]` |
| `backend/app/api/main.py` | `api_router.include_router(notes.router)` |
| `backend/app/alembic/versions/<rev>_add_note.py` | Autogenerated, then reviewed |
| `backend/app/events.py` | Optional: `event_type("note.created")` and its handler |
| `backend/tests/utils/note.py`, `backend/tests/api/routes/test_notes.py`, `backend/tests/crud/test_note.py` | Copies of the `Item` tests: create, read, 404, 403, list, update, delete |
| `frontend/src/client/*`, `mobile/src/client/*` | Regenerated. Never edited by hand. |
| `mobile/app/notes/index.tsx`, `mobile/app/notes/[id].tsx` | List and detail screens |
| `mobile/.maestro/notes.yaml` | Create, edit, and delete a note |
| `frontend/src/routes/_layout/notes.tsx`, `frontend/src/components/Notes/*` | Optional web page, copied from `Items` |
| `verify/api/notes.ts` | CRUD and permission checks through the generated client |

Model, following `Item`:

```python
class NoteBase(SQLModel):
	title: str = Field(min_length=1, max_length=255)
	body: str = Field(default="", max_length=10_000)

class NoteCreate(NoteBase):
	pass

class NoteUpdate(SQLModel):
	title: str | None = Field(default=None, min_length=1, max_length=255)
	body: str | None = Field(default=None, max_length=10_000)

class Note(NoteBase, table=True):
	id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
	created_at: datetime | None = Field(default_factory=get_datetime_utc)
	owner_id: uuid.UUID = Field(foreign_key="user.id", nullable=False, ondelete="CASCADE")
	owner: User | None = Relationship(back_populates="notes")

class NotePublic(NoteBase):
	id: uuid.UUID
	owner_id: uuid.UUID
	created_at: datetime | None = None

class NotesPublic(SQLModel):
	data: list[NotePublic]
	count: int
```

CRUD and route:

```python
# crud.py
def create_note(*, session: Session, note_in: NoteCreate, owner_id: uuid.UUID) -> Note:
	note = Note.model_validate(note_in, update={"owner_id": owner_id})
	session.add(note)
	publish(session, Event(type="note.created", payload={"note_id": str(note.id)}))  # optional
	session.commit()
	session.refresh(note)
	return note

# api/routes/notes.py
@router.post("/", response_model=NotePublic)
def create_note(*, session: SessionDep, current_user: CurrentUser, note_in: NoteCreate) -> Any:
	return crud.create_note(session=session, note_in=note_in, owner_id=current_user.id)
```

Ownership follows `items.py`. `CurrentUser` from `app/api/deps.py` requires a valid token. Non-superusers get 403 on a note they do not own, and the list query filters on `owner_id`. `items.py` repeats the lookup, 404, and 403 block four times. A helper `get_owned_or_404(session, Note, id, current_user)` in `app/api/deps.py` replaces those copies for every resource.

Steps after the code:

1. Start the database: `docker compose up -d --wait db`. `compose.override.yml` publishes port 5432, and `.env` points `DATABASE_URL` at `localhost:5432/app`.
2. Generate the migration: `cd backend && uv run alembic revision --autogenerate -m "Add note"`. `alembic/env.py` compares against `SQLModel.metadata` with `compare_type=True`. A model is seen only if `app.models` imports it.
3. Review the migration. Autogenerate reads a renamed column as a drop plus an add, which loses data. It also misses server defaults, CHECK constraints, and enum value changes.
4. Apply it: `docker compose run --rm prestart`.
5. Regenerate both clients: `./scripts/generate-client.sh`. `NotesService.readNotes`, `createNote`, and the other methods appear in `frontend/src/client/sdk.gen.ts` and `mobile/src/client/sdk.gen.ts`.
6. Use the client in the mobile screen with TanStack Query, the same pattern as `frontend/src/routes/_layout/items.tsx`:

```tsx
const { data } = useQuery({
	queryKey: ["notes"],
	queryFn: async () => (await NotesService.readNotes({ query: { skip: 0, limit: 100 } })).data,
});
```

Proof in the PR: `./verify backend migrations api mobile e2e`. Add `web` for a web page and `async` for an event.

### Proposal: `./scripts/new-resource`

```
./scripts/new-resource Note --fields "title:str,body:str=" [--no-owner] [--event] [--web]
```

It writes every file in the table above, then runs the autogenerate and client steps. It does not apply the migration. A person reviews the migration first.

| | Copy `Item` by hand | `new-resource` scaffold |
| --- | --- | --- |
| Time per resource | About an hour, about 15 files | Minutes |
| Mistakes | Missed registration, missed ownership check, missed test | Same output every time |
| Upkeep | None | Templates must track the `Item` pattern. `./verify scaffold` generates a throwaway resource in CI and runs `backend` and `api` on it. |
| Generated code | Hand-written | Plain code with no runtime magic. Apps edit it freely. |

Recommendation: build the scaffold. `Note` lands as its first output.

### Changing an existing resource

Shipped mobile apps update weeks or months after the backend. Store review and users who skip updates both cause the lag. The backend must serve every supported client version at once, so schema changes run in phases.

API rules:

- Within `/api/v1`, changes are additive only. Allowed: new endpoints, new optional request fields, new response fields.
- Breaking: removing or renaming a field, making a request field required, and changing a field's type.
- A breaking change waits until every client version that uses the old shape is below the minimum supported version. Until then, the old field stays and is marked `deprecated` in OpenAPI.
- Mobile sends `X-App-Version`. Below the minimum, the backend returns 426 and the app shows an update screen.
- `./verify api` runs `oasdiff breaking` between `verify/contracts/openapi-<last mobile release>.json` and the current `openapi.json`. A breaking change fails the PR.

Worked example: split `User.full_name` into `given_name` and `family_name`. `full_name` is in `UserBase`, `UserRegister`, `UserUpdate`, and `UserUpdateMe` today.

| Phase | Release | Database | API |
| --- | --- | --- | --- |
| 1. Expand | N | Add nullable `given_name` and `family_name` | `UserPublic` returns all three fields. Update schemas accept either shape. Every write keeps both shapes in sync. |
| 2. Backfill | N, after deploy | Fill the new columns from `full_name` | No change |
| 3. Move clients | N+1 | No change | Web and new mobile builds read and write the new fields |
| 4. Contract | After the last client that reads `full_name` falls below the minimum version | Drop `full_name` in a migration marked `# phase: contract` | Remove `full_name` from schemas. The alternative is to keep it forever as a computed response field. |

Splitting a name is lossy. "Mary Ann van der Berg" has no correct split. The backfill rule is a product decision, so the example uses "last word is the family name" and states that rule.

Backfills:

| Table size | Where | How |
| --- | --- | --- |
| Under about 100k rows | In the migration | `op.execute("UPDATE ... WHERE given_name IS NULL")` |
| Larger | Outbox job | The migration only adds columns. A `backfill.user_names` event runs batches of 1,000 ids by keyset pagination. Each batch is its own transaction, and `WHERE given_name IS NULL` makes reruns safe. |

Postgres locks:

| Operation | Problem | Safe form |
| --- | --- | --- |
| `ADD COLUMN` nullable or with a constant default | None. Postgres 11 and later change only metadata. | Use as is |
| `ADD COLUMN ... NOT NULL` with no default | Fails on a table that has rows | Add nullable, backfill, then enforce |
| `SET NOT NULL` | Scans the table under an exclusive lock | `ADD CONSTRAINT ... CHECK (col IS NOT NULL) NOT VALID`, then `VALIDATE CONSTRAINT`, then `SET NOT NULL`. Postgres 12 and later skip the scan when a valid CHECK exists. |
| `CREATE INDEX` | Blocks writes | `CREATE INDEX CONCURRENTLY` inside `with op.get_context().autocommit_block():`, because it cannot run in a transaction |
| `ADD FOREIGN KEY` | Locks both tables and scans | Add with `NOT VALID`, then `VALIDATE CONSTRAINT` |
| `ALTER COLUMN TYPE` | Rewrites the table in most cases | New column, backfill, switch reads, drop the old column |
| `RENAME COLUMN` | Instant, but breaks running code at once | Expand and contract |

`alembic/env.py` sets `lock_timeout = '5s'` on the migration connection. A migration that waits behind a long transaction fails, instead of holding a lock queue that blocks all traffic.

Rollback policy:

- Every migration has a working `downgrade()`. `./verify migrations` proves it in dev and CI.
- Deployed environments roll forward. A bad migration gets fixed by a new migration.
- Expand migrations are safe to leave in place when app code rolls back. That is why expand comes first.
- Never run a contract migration's `downgrade()` in production. The dropped data is gone.

`./verify migrations` runs these checks:

1. `alembic upgrade head` on an empty `app_migrate` database.
2. `alembic check`, which fails when `models.py` has changes that no migration covers.
3. Seed data at the previous release's head with `backend/scripts/seed.py`, upgrade to head, and assert that row counts held and backfilled columns are set.
4. `alembic downgrade -1`, then `alembic upgrade head`.
5. Fail on `drop_column`, `drop_table`, or a column type change in any migration without `# phase: contract`.

Old-client contract test: each mobile release copies `openapi.json` and `mobile/src/client/` into `verify/contracts/mobile-<version>/`. `./verify api` runs the API checks with the current client, then with every snapshot at or above the minimum supported version, against the new backend.

## Design bootstrapping

### UI design system

The web client already has a design system. It uses Tailwind v4 through `@tailwindcss/vite` and shadcn (`frontend/components.json`, style `new-york`). Its tokens are CSS variables in `frontend/src/index.css`, with `:root` and `.dark` blocks in `oklch()` colors. Dark mode is a class set by `frontend/src/components/theme-provider.tsx`. `frontend/src/components/ui/` holds 24 components built on Radix, with lucide icons.

React Native does not parse `oklch()`. `@react-native/normalize-colors` accepts hex, `rgb`, `hsl`, and `hwb`. Tokens therefore need one source that builds into two formats.

Decision: a `packages/tokens` package (`@framework/tokens`).

| Piece | Decision |
| --- | --- |
| Source | `packages/tokens/src/tokens.ts`. Semantic colors for light and dark, named like the shadcn variables (`background`, `foreground`, `primary`, `muted`, `destructive`, `border`, `ring`). Spacing scale, radius, and type scale. |
| Web output | `frontend/src/tokens.css` with `:root` and `.dark` variables in `oklch()`. `index.css` imports it in place of its inline blocks. shadcn names stay, so `npx shadcn add` keeps working. |
| Mobile output | `tokens.native.ts` with hex colors, converted at build time |
| Theming | Web keeps `theme-provider.tsx`. Mobile sets `userInterfaceStyle: "automatic"` in `app.json`, reads `useColorScheme()`, and stores a user override. A `ThemeProvider` hands out the tokens for the current scheme. |
| Mobile base components | `mobile/src/ui/`: `Screen`, `Text`, `Button`, `Input`, `Card`, `ListRow`, `EmptyState`, `Toast`, and `StreamingText` for LLM output |

Accessibility baseline:

| Rule | Check |
| --- | --- |
| Text contrast at least 4.5:1 (WCAG AA) for every foreground and background pair, in both themes | Unit test in `packages/tokens` |
| Touch targets at least 44 pt on iOS and 48 dp on Android | Base components enforce a minimum size |
| Text follows the system font size | `allowFontScaling` stays on. Text containers have no fixed height. |
| Every pressable has `accessibilityRole` and `accessibilityLabel` | Lint rule on `mobile/` |
| Web routes have no axe violations | `@axe-core/playwright` in `./verify design` |

`./verify design` checks that generated token files match the source, runs the contrast test, and runs axe on web routes. Visual snapshots are opt-in with `--visual`: Playwright `toHaveScreenshot` on web and Maestro `takeScreenshot` with an image diff on mobile. Fonts and rendering differ across machines, which makes snapshots flaky by default.

Mobile styling options:

| Option | Shares tokens with web | State in November 2026 | Cost |
| --- | --- | --- | --- |
| NativeWind | Same Tailwind class names | Stable 4.2.7 supports Tailwind v3 only. The web client uses v4. Tailwind v4 support is 5.0.0-rc.1, pinned to an exact RC of `react-native-css`. The RC line has had native bugs on CSS-variable colors. Issue #1870, where `bg-primary/80` rendered no color, was closed in November. | A Babel and Metro transform. With 4.x, two Tailwind majors in one repo. |
| Tamagui | No. It has its own token and theme system. | Stable, and targets web too | Its own compiler and component library, which duplicates shadcn on web |
| `StyleSheet` with generated tokens | Same values, not class names | Built into React Native | About 9 base components written by hand. No class-name parity with web. |

Recommendation: `StyleSheet` with generated tokens. It adds no dependency and works with the current Expo SDK. Revisit NativeWind when 5.x moves to the npm `latest` tag. Tokens stay the source either way, so a later move happens one component at a time.

### Starting a new app

1. Generate the app:

	```
	uvx copier copy --vcs-ref framework-v0.1.0 gh:hronik1/mobile-app-framework my-app
	```

	Copier asks for `project_name`, `project_slug`, `bundle_id`, `domain`, and `keep_web`. It writes `.copier-answers.yml`, which `copier update` needs later. The repo is private, so this step needs git access to it.

2. Copier renders the names. These places hold template branding today:

	| File | Today | Rendered from |
	| --- | --- | --- |
	| `.env` | `PROJECT_NAME="Full Stack FastAPI Project"` | `project_name` |
	| `frontend/index.html`, `frontend/src/components/Common/Footer.tsx` | Template name | `project_name` |
	| `package.json` | `"name": "fastapi-full-stack-template"` | `project_slug` |
	| `compose.yml` | `image: backend:latest` | `<project_slug>-backend` |
	| `mobile/app.json` | New in this framework | `name`, `slug`, `ios.bundleIdentifier`, `android.package` |

3. Copier's `_tasks` runs `scripts/init-env`. The template commits `.env` with `changethis` values, and `config.py` raises on them outside development. Apps commit `.env.example` and gitignore `.env`. `init-env` writes `.env` with fresh `SECRET_KEY`, `POSTGRES_PASSWORD`, and `FIRST_SUPERUSER_PASSWORD` values from `secrets.token_urlsafe(32)`. CI generates its own values per run, because its database is thrown away, so CI needs no repo secrets.
4. Install and start: `uv sync`, `bun install`, `docker compose up -d --wait`. The `prestart` service migrates and creates the superuser.
5. Build the mobile dev build: `cd mobile && npx expo run:ios`.
6. Run `./verify all`. A new app is ready when every layer passes. Commit that output with the first commit.

## Deployment and scaling

Goal: start on one VM, then scale out without redesigning the app.

### Orchestrator

| Option | Tradeoff |
| --- | --- |
| k3s | Small single-binary Kubernetes. Bundles Traefik, the `local-path` volume provisioner, and a deploy controller. |
| Kamal | Deploys Docker containers over SSH with zero-downtime restarts. Simplest on one VM. No scheduler, so scaling to several nodes is manual. |
| Docker Swarm | Simple multi-node orchestration. Little development activity and a shrinking ecosystem. |
| Nomad | One binary for scheduling containers and other workloads. HashiCorp changed Nomad to a non-open-source license in 2023. |
| kubeadm | Full upstream Kubernetes. More control-plane components to size and maintain than k3s. |

Decision: k3s in production too.

- Small footprint, so one modest VM runs the control plane and the app.
- Ships with Traefik ingress and local storage, so neither needs a separate install.
- One install script and one binary to operate.
- Conformant Kubernetes, so the same Helm chart runs on EKS, GKE, or AKS later.

Day one is one server node. Agent nodes join later with a join token. A highly available control plane with embedded etcd is a later step. It needs at least three server nodes, because etcd needs a majority to write. A single-node cluster can switch to etcd by restarting with `--cluster-init`.

### Helm chart

One chart in `deploy/chart/`. Values files per environment: `deploy/values/ci.yaml`, `staging.yaml`, and `prod.yaml`.

| Chart object | Maps to | Notes |
| --- | --- | --- |
| `Deployment` backend | `backend` compose service | Reads all config from env. New `/healthz` and `/readyz` probes (see below). |
| `Deployment` worker | `worker` compose service | Same backend image, command `python -m app.worker`. |
| `Job` prestart | `prestart` compose service | Command `bash scripts/prestart.sh`. Runs as a Helm `pre-install,pre-upgrade` hook. Helm waits for hooks, so migrations finish before new backend pods roll out. Expand and contract migrations depend on this order. |
| StatefulSet postgres | `db` compose service (`postgres:18`) | Day one only, behind a `postgres.enabled` value. See Postgres path. |
| `Ingress` | Traefik `proxy` compose service | k3s bundles Traefik. cert-manager issues Let's Encrypt certificates. |
| `Service` | compose service DNS | Cluster DNS names `backend` and `postgres`. |
| `Secret` | compose env from `.env` | `DATABASE_URL`, `SECRET_KEY`, object storage keys. |
| `HorizontalPodAutoscaler` | none | Optional, off by default. |

The web build is static files. The backend image contains it. `backend/Dockerfile` builds `frontend/` and copies the output to `backend/app/frontend`, and `app.frontend()` in `backend/app/main.py` serves it. It stays there, behind the same hostname. The alternative is an object storage bucket with a CDN, later.

### Stateless invariants

Every backend and worker pod can restart, move to another node, or be replaced by a new replica without losing state.

| Invariant | How |
| --- | --- |
| Config comes only from env | `backend/app/core/config.py` reads settings with pydantic-settings. Keep it that way. |
| No state on local disk | Pods have no persistent volumes. |
| Uploads go to S3-compatible object storage | The template has no upload code. Add storage behind one interface, `put`, `get`, `delete`, and signed URLs, so the provider can change. |
| Health and readiness endpoints | `GET /api/v1/utils/health-check/` exists but returns `true` without touching the database. Add `/healthz` at the root for liveness, with the same behavior. Add `/readyz`, which runs `SELECT 1`. Keep `/api/v1/utils/health-check/`, because the compose healthcheck and `test-docker-compose.yml` call it. A pod that cannot reach Postgres leaves rotation. |
| Workers scale by row locking | `FOR UPDATE SKIP LOCKED` lets any number of worker replicas claim different rows. |
| Images built in CI, pushed to GHCR, tagged by git SHA | `values.image.tag` selects the version. Tags are immutable. `latest` is not used. |

Graceful shutdown: on `SIGTERM`, the pod fails `/readyz`, finishes in-flight requests, then exits. The worker finishes its current batch and stops claiming rows. Kubernetes defaults give 30 seconds (`terminationGracePeriodSeconds`). Set `preStop` and `--timeout-graceful-shutdown` so the drain fits in that window.

### Postgres path

| Stage | Where Postgres runs | Backups |
| --- | --- | --- |
| Day one | In the cluster, `StatefulSet` on a `local-path` volume | See options below |
| Later | Managed Postgres from the cloud provider | Provider backups and point-in-time recovery |
| Switch | Set `postgres.enabled: false` and put the managed `DATABASE_URL` in the Secret. No app change. | |

Backup options for in-cluster Postgres:

| Option | What it gives | Cost |
| --- | --- | --- |
| `pg_dump` CronJob to object storage | Daily logical dumps. Restore is a full `pg_restore`. | Simple. Loses data since the last dump. No point-in-time recovery. |
| CloudNativePG operator | Continuous WAL archiving to object storage, point-in-time recovery, replicas, failover | One operator to install and learn. |

Recommendation: CloudNativePG for in-cluster Postgres, because the day-one database sits on one disk and needs point-in-time recovery. If the app plans to move to managed Postgres within weeks, the `pg_dump` CronJob is enough for that period.

### Service discovery

| Caller | How it finds the API |
| --- | --- |
| Mobile | At build time. `EXPO_PUBLIC_API_URL` is set per EAS build profile. One stable hostname per environment, behind DNS and TLS. No runtime discovery. |
| Web | At build time. Vite reads `VITE_API_URL`. |
| Backend and worker inside the cluster | Kubernetes Service DNS: `backend`, `postgres`. No extra discovery layer. |

`GET /api/v1/meta` returns `min_supported_app_version`, the current API version, and feature flags. The app calls it at launch. Below the minimum version, the app shows an update screen, and the backend rejects requests from old builds with 426. This is the minimum-version rule from [Changing an existing resource](#changing-an-existing-resource).

### Environments

| Environment | Platform | Purpose |
| --- | --- | --- |
| Local dev | Docker compose, unchanged | Fast inner loop |
| CI | k3d, a k3s cluster in Docker | `./verify deploy` |
| Production | k3s on one or more VMs | Live app |
| Later | Managed Kubernetes | Values change only |

`./verify deploy`:

1. Create a throwaway k3d cluster with Traefik.
2. Build the backend image and load it into the cluster.
3. Install cert-manager with a self-signed issuer. Let's Encrypt is not reachable from CI.
4. `helm install` with `deploy/values/ci.yaml`.
5. Wait for the prestart Job, then for backend and worker to be ready.
6. Check `/healthz`, `/readyz`, and `/api/v1/meta` through the ingress.
7. Run the `verify/api` smoke checks through the generated client.
8. Upgrade to a second copy of the image with a new tag. Check the migration Job runs first and no request fails during the rolling update.
9. Delete the cluster, also on failure.

### Node provisioning

Terraform, or OpenTofu, creates the VM, DNS records, and firewall. cloud-init installs k3s and sets the join token. Templates use provider-agnostic module boundaries until the cloud is chosen. Each cloud still needs its own provider block and resource types.

### Deploy flow

1. CI builds the backend image and pushes `ghcr.io/<org>/<app>:<sha>`.
2. `helm upgrade --install` with `--set image.tag=<sha>`, using a kubeconfig limited to the app namespace. At first a person runs this step.
3. The prestart Job runs migrations. If it fails, Helm stops and the old backend keeps serving.
4. The backend and worker roll out one pod at a time with zero unavailable pods.

Rollback: `helm rollback` returns the app to the previous image. The database rolls forward only, per the rollback policy in [Changing an existing resource](#changing-an-existing-resource). So an image rollback is safe only while the last migration was additive.

### Scaling ladder

The outbox limit below is an estimate, not a measurement.

| Step | Change | Why move to the next step |
| --- | --- | --- |
| 1 | One VM running k3s, Postgres in the cluster | VM CPU or memory runs out |
| 2 | Resize the VM | Largest VM the provider offers |
| 3 | More backend replicas on the same node, optional HPA | Node capacity runs out. Postgres on the same node competes for it. |
| 4 | Externalize Postgres to managed Postgres | Provider takes over backups and failover |
| 5 | Add agent nodes | One control-plane server node is still a single point of failure |
| 6 | HA control plane, three server nodes with embedded etcd | Control plane survives one server failure. Running the control plane is still our job. |
| 7 | Move to managed Kubernetes | Provider runs the control plane |

Separately from nodes, the outbox as a queue should hold up to hundreds of events per second. Beyond that, polling and table growth push toward a broker or Temporal. `./verify async` can add a throughput check later.

## PR stack

Each PR includes its `./verify` output as proof. The stack lands together through rebase-merge.

| # | PR | Proof in PR |
| --- | --- | --- |
| 1 | Trim template: drop deploy and upstream-only CI, keep web, add `.env.example` | Existing backend and Playwright tests pass |
| 2 | `./verify` entry point, `prestart` service, `app_test` database, `backend` and `api` layers | `./verify backend`, `./verify api` |
| 3 | `./verify migrations`, `lock_timeout` in `env.py`, `oasdiff` check | `./verify migrations` |
| 4 | Outbox, worker service, `./verify async` | `./verify async` |
| 5 | Expo shell, generated client into `mobile/`, login | App logs in on simulator (screenshot), client diff check |
| 6 | `@framework/tokens`, `tokens.css` for web, mobile base components, `./verify design` | `./verify design`, `./verify web` |
| 7 | `LLM` interface, `FakeLLM`, `./verify llm` | `./verify llm` |
| 8 | llama.rn runtime, `LlamaCppHostLLM`, smoke test, `llm-eval` with `todo-extract` | `./verify llm --real`, eval report |
| 9 | Maestro flows, `./verify mobile` and `./verify e2e` | `./verify mobile`, `./verify e2e` |
| 10 | `./scripts/new-resource`, `Note` generated by it, `./verify scaffold` | `./verify backend migrations api mobile e2e scaffold` |
| 11 | CI workflows | Green Actions run on the PR |
| 12 | Packages, copier template, `init-env`, new-app flow, upgrade path, contract snapshots | `copier copy` and `copier update` followed by `./verify all` |
| 13 | Helm chart, `deploy/values/`, `/healthz` and `/readyz`, `/api/v1/meta`, graceful shutdown, `./verify deploy` in CI | `./verify deploy`, including the rolling-upgrade check |
| 14 | Terraform and cloud-init for one k3s VM, backups, manual `helm upgrade` deploy | First manual deploy to the VM, `/healthz` over TLS |

## Open questions

1. **Model distribution.** Bundle the GGUF in the app, or download it on first launch? Downloads keep the binary small but need hosting, resume, checksum checks, and a no-network state.
2. **First simulator platform.** iOS or Android first for `mobile` and `e2e` in CI? iOS needs macOS runners. Android emulators run on Linux with KVM and cost less.
3. **macOS runner cost.** macOS minutes cost about 10 times Linux minutes on GitHub-hosted runners. Run `mobile` and `e2e` on every PR, or only on PRs that touch `mobile/` plus nightly?
4. **Default eval model.** Which small GGUF is the default for the example app and the baseline?
5. **Host and device drift.** How far may host eval scores and on-device spot-check scores differ before a run fails? This depends on how closely `llama-server` can track the llama.cpp version inside llama.rn.
6. **Event ordering.** Do example-app events need per-entity order? If so, add an `ordering_key` column and claim only the oldest pending row per key. That costs throughput.
7. **Copier template location.** The repo root is the example app, but `copier update` needs a template with Jinja files and `copier.yml`. Option A: keep the template in `template/` (`_subdirectory`) and render the example app from it in CI. Option B: make the root the template and accept Jinja markers in example-app files.
8. **Package names.** `framework-core` and `@framework/*` are placeholders. Pick a real name before any tag ships.
9. **Client support window.** How long must the backend serve an old mobile build before the minimum version moves up and forces an update? This sets how long expand and contract takes.
10. **Backfill threshold.** Is 100k rows the right cutoff between a backfill in the migration and an outbox job?
11. **Scaffold defaults.** Should `new-resource` generate a web page by default, or only with `--web`?
12. **Mobile styling.** Accept `StyleSheet` with tokens now and revisit NativeWind when 5.x is stable, or adopt the NativeWind RC today for class-name parity with web?
13. **Cloud provider.** Which provider hosts the VM, DNS, and later managed Postgres? Terraform and cloud-init stay provider-agnostic until then.
14. **Postgres day one.** In-cluster Postgres with CloudNativePG backups (recommended), or managed Postgres from day one? Managed costs more but removes database operations.
15. **Backup target.** Which S3-compatible object storage holds backups and uploads, and in which region?
16. **Who deploys to production.** A person with a scoped kubeconfig, or GitHub Actions through a GitHub environment with required approval? Who holds the kubeconfig?
17. **Staging.** Does the app need a staging environment on k3s, or is `./verify deploy` on k3d enough before production?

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
| A migration locks a hot table | `lock_timeout = '5s'`, the lock table above, and the contract-marker lint |
| Old mobile builds break on an API change | Additive-only `/api/v1`, `oasdiff`, snapshot contract tests, and the 426 minimum-version check |
| Kubernetes learning curve | Compose stays for local dev. `./verify deploy` exercises the chart on every change to it. One chart, three values files. |
| Single point of failure until nodes are added | One VM on day one. Add agent nodes, then an HA control plane (three server nodes). |
| In-cluster database operations and backups | CloudNativePG with continuous archiving. Test a restore on a schedule. Move to managed Postgres. |
| GHCR image or kubeconfig leaked from CI | Scoped kubeconfig limited to the app namespace, stored as a GitHub environment secret. SHA-tagged images. |
| Upstream template moves on | Backend stays close to upstream. Pull upstream fixes per release. |
