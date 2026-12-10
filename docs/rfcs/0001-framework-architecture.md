# RFC 0001: Mobile app framework architecture

| Field | Value |
| --- | --- |
| Status | Draft, for review by Brent |
| Base | `fastapi/full-stack-fastapi-template` at `f8c6c147` (local commit `d3f331e`) |
| Date | 2026-11-29 |

## Summary

This repo becomes a framework for mobile apps with an on-device LLM. It keeps the template's FastAPI backend and React web client. It adds an Expo app, an LLM interface with fake and real runtimes, a Postgres outbox with a worker, durable workflows on Temporal, shared design tokens, and one `./verify` command per layer. A new app picks its features (async, web, search, cache, flags, observability, LLM) when it is created and can change them later. Search and extra Postgres extensions are designed in v1 and ship in v1.1. Apps take framework updates through versioned packages and `copier update`.

## Architecture at a glance

### Runtime data flow

```mermaid
flowchart LR
	subgraph clients[Clients]
		app[Expo app<br/>on-device LLM]
		web[Web client]
	end
	ing[Traefik ingress]
	api[API pods<br/>FastAPI]
	wrk[Worker pods<br/>outbox handlers<br/>no inbound traffic]
	wfw[Workflow worker pods<br/>no inbound traffic]
	tmp[Temporal server]
	os[OpenSearch<br/>v1.1]
	ext[S3 or external APIs]
	flagsrc[flags.json in git<br/>mounted as ConfigMap]
	flagd[flagd]
	subgraph pg[Postgres, one CloudNativePG cluster]
		dom[(app db: domain tables<br/>user, item, note)]
		obx[(app db: outbox<br/>type, queue, payload, status,<br/>attempts, available_at,<br/>dedupe_key, traceparent)]
		pe[(processed_event)]
		dlq[(outbox_dead_letter)]
		tdb[(temporal and<br/>temporal_visibility dbs)]
	end
	app -- "HTTPS request" --> ing
	app -- "GET /api/v1/meta<br/>(evaluated flags, min app version,<br/>cached on device)" --> ing
	web -- "HTTPS request" --> ing
	ing -- routes --> api
	api -- "1. INSERT/UPDATE domain row<br/>+ INSERT outbox row<br/>(one transaction, publish)" --> pg
	wrk -- "2. poll and claim batch<br/>SELECT ... FOR UPDATE SKIP LOCKED LIMIT n" --> obx
	wrk -- "3. run @handler,<br/>INSERT processed_event" --> pg
	wrk -- "4a. mark done, or<br/>4b. retry with backoff, or<br/>4c. move to dead-letter" --> obx
	wrk -. "call with event id<br/>as idempotency key" .-> ext
	flagsrc -- "file sync" --> flagd
	api -- "evaluates flags<br/>(OpenFeature)" --> flagd
	api -. reads .-> cache[(Valkey, optional)]
	wrk -. "start workflow<br/>(id = event id)" .-> tmp
	wfw -. "poll tasks,<br/>run activities" .-> tmp
	wfw -. "activities read<br/>and write" .-> dom
	tmp -. persists .-> tdb
	wrk -. "upsert or delete<br/>search documents" .-> os
	api -. "search query" .-> os

	classDef dim fill:#f4f4f4,stroke:#bbb,color:#666
	class cache,tmp,wfw,os dim
```

- **How events reach the worker.** Nothing pushes to the worker. It has no Service and receives no traffic. It polls `outbox` and claims a batch with `FOR UPDATE SKIP LOCKED`, so several worker replicas claim different rows. The RFC does not use `LISTEN`/`NOTIFY`.
- **One transaction.** The domain row and its outbox row commit together, so an event exists only if the change committed.
- **Trace.** `publish()` stores the request's W3C `traceparent` on the outbox row. The worker starts the handler span as its child, so one trace covers the request, the outbox insert, and the handler.
- **Handler writes.** Handlers write to Postgres in the same transaction as their `processed_event` row, which makes those writes happen once. Calls to S3 or external APIs happen at least once.
- **Flags.** Flag definitions live in git and reach flagd as a mounted ConfigMap. The API evaluates them through OpenFeature. Clients never talk to flagd. They read evaluated flags from `GET /api/v1/meta` and cache them.
- **Workflows.** A handler can start a Temporal workflow. A separate workflow worker polls Temporal and runs the steps.
- **Grey nodes** are optional or not in v1, and are not on the event path. The API and workers also send traces, metrics, and logs to the OTel Collector (not drawn).

### Deployment in k3s

```mermaid
flowchart TB
	vals["deploy/values/&lt;env&gt;.yaml<br/>+ image.tag=&lt;sha&gt;<br/>+ flags from deploy/flags/flags.json"] -- "helm upgrade --install<br/>--set-file flags=..." --> app
	ghcr["GHCR<br/>ghcr.io/&lt;org&gt;/&lt;app&gt;:&lt;sha&gt;"] -- "pull image" --> node
	tf[Terraform/OpenTofu<br/>+ cloud-init] -- "creates VM,<br/>installs k3s" --> node

	subgraph node["k3s server node (day one: 1 VM)"]
		subgraph kube[kube-system]
			traefik[Traefik<br/>bundled with k3s]
			lp[local-path<br/>volume provisioner]
		end
		subgraph cert[cert-manager]
			cm[cert-manager<br/>Let's Encrypt certificates]
		end
		subgraph cnpg[cnpg-system]
			op[CloudNativePG operator]
		end
		subgraph app["app namespace"]
			ingr[Ingress<br/>host per env]
			sec[Secrets:<br/>DATABASE_URL, SECRET_KEY,<br/>S3 keys]
			pre[Job prestart<br/>Helm pre-upgrade hook,<br/>alembic upgrade head]
			apiSvc[Service api]
			apiD[Deployment api<br/>backend image]
			wrkD[Deployment worker<br/>backend image,<br/>command app.worker, no Service]
			fSvc[Service flagd]
			fd[Deployment flagd]
			fcm[ConfigMap flags<br/>flags.json]
			pgc["CloudNativePG Cluster postgres<br/>1 primary instance<br/>databases: app<br/>(+ temporal, temporal_visibility)"]
			pvc[(PVC, local-path)]
			vk[Valkey<br/>optional]
			col[Deployment otel-collector]
			tsch[Job temporal-schema<br/>Helm hook]
			tSvc[Service temporal-frontend]
			tmp[Deployment temporal<br/>server]
			tui[Deployment temporal-ui]
			wfw[Deployment workflow-worker<br/>no Service]
			osd[OpenSearch<br/>v1.1]
		end
		subgraph obs[observability]
			lgtm[otel-lgtm, optional]
		end
	end

	traefik --> ingr --> apiSvc --> apiD
	apiD --> pgc
	wrkD -- "polls outbox" --> pgc
	pre -- "migrates first" --> pgc
	pgc --> pvc
	op -. manages .-> pgc
	cm -. TLS secret for .-> ingr
	sec -. env .-> apiD
	sec -. env .-> wrkD
	sec -. env .-> pre
	apiD -- "evaluates flags<br/>(OpenFeature)" --> fSvc --> fd
	fcm -. "mounted file" .-> fd
	wrkD -. "start workflow" .-> tSvc
	wfw -. polls .-> tSvc
	tSvc --> tmp -. persists .-> pgc
	tsch -. "creates schema" .-> pgc
	tui -.-> tSvc
	wrkD -. "index documents" .-> osd

	classDef dim fill:#f4f4f4,stroke:#bbb,color:#666
	class vk,tsch,tSvc,tmp,tui,wfw,osd,lgtm dim
```

**Namespaces.** The RFC names only "the app namespace". This diagram picks a minimal set: `app` (chart objects and the Postgres cluster), `cnpg-system` (CloudNativePG operator), `cert-manager`, `observability` (optional self-hosted telemetry, off in production with a SaaS backend), and k3s's own `kube-system` (Traefik, local-path). Temporal and OpenSearch, when enabled, run in `app`.

**Reading the diagram.**

- Terraform or OpenTofu creates the VM, DNS, and firewall. cloud-init installs k3s.
- CI pushes the backend image to GHCR, tagged by git SHA. API, worker, workflow worker, and prestart pods pull the same image. Prestart runs `alembic upgrade head` as a Helm pre-upgrade hook and must finish before new API and worker pods roll.
- The worker and workflow worker Deployments have no Service, because they receive no requests. The worker polls Postgres. The workflow worker polls Temporal.
- Flag definitions come from `deploy/flags/flags.json`. Helm reads files only inside the chart, so the deploy passes it with `--set-file`, and the chart renders the ConfigMap that flagd mounts.
- Secrets are Kubernetes Secrets. Only the prestart Job uses the `app_migrator` role.
- Grey objects are optional, and OpenSearch is v1.1. Valkey, Temporal, and the observability namespace exist only when their feature is on.

**Scaling out.**

- Add agent nodes with a join token. The scheduler spreads API and worker replicas across nodes. A later step is a highly available control plane with three server nodes.
- Postgres stays one CloudNativePG primary. To survive node loss, add replica instances on other nodes, with automatic failover. Or move to managed Postgres through `DATABASE_URL`.
- With one node, Postgres data sits on that node's disk, so backups to object storage matter from day one.

## Goals

- Start a new app with a working backend, web client, mobile client, auth, and async jobs.
- Run an LLM on the device behind one interface that tests can replace.
- Prove each layer works with one command whose output goes into the PR.
- Measure LLM quality as numbers per task, and fail a model swap that makes them worse.
- Let apps on older framework versions upgrade with a defined, verified path.
- Let a new app choose its features at creation, and add or drop them later.

## Non-goals

- Publishing to the App Store or Play Store.
- Building any specific app. The repo ships one example app to exercise the framework.
- Calling an LLM from the backend. This RFC covers on-device inference only.
- Kafka or any replayable event log. Debezium into Kafka is future work.
- Search and extra Postgres extensions in v1. v1 designs the slots. v1.1 ships them.
- Publishing packages to npm or PyPI. That needs Brent's approval first.
- Picking a cloud provider. The deployment design stays provider-agnostic.

## Repo layout

```
mobile-app-framework/
├── backend/                 # FastAPI, SQLModel, Postgres, uv, pytest (close to upstream)
│   └── app/
│       ├── resources/       # one folder per resource: models, schemas, repo, service, routes, events
│       ├── worker.py        # outbox worker entry point: imports handlers, runs the loop
│       ├── workflow_worker.py  # Temporal worker, only with workflows
│       └── workflows/       # Temporal workflow definitions, only with workflows
├── frontend/                # template React/Vite web client, trimmed, Playwright tests
├── mobile/                  # Expo dev build, TypeScript, expo-router
│   ├── app/                 # expo-router routes
│   ├── src/client/          # generated hey-api client (do not edit)
│   ├── src/llm/             # LLM interface, FakeLLM, LlamaRnLLM
│   ├── src/ui/              # base components built on @framework/tokens
│   └── .maestro/            # Maestro flows
├── packages/
│   ├── framework-core/      # Python: outbox, worker, scheduler, workflows, search, OwnedRepository, cache, flags, telemetry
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
├── framework.yml            # enabled features, written by copier, read by ./verify
├── backend/extensions.txt   # declared Postgres extensions
├── deploy/
│   ├── chart/               # Helm chart: api, worker, prestart Job, Postgres, flagd, Temporal, ingress
│   ├── values/              # ci.yaml, staging.yaml, prod.yaml
│   ├── flags/               # flags.json for flagd
│   └── terraform/           # VM, DNS, firewall. cloud-init installs k3s.
├── copier.yml               # scaffold template config and feature questions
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
| Tests | `app_test_template`, cloned per pytest worker. See [Multi-developer isolation](#multi-developer-isolation). | `alembic upgrade head` against the template. Tests use the migration chain, not `create_all`, so every run exercises the migrations. |
| CI | Same databases on an ephemeral compose `db` per job | Same as tests |
| Deployed (k3s) | In-cluster CloudNativePG `Cluster` with one primary instance, later managed Postgres through `DATABASE_URL` | The Helm `prestart` Job (hook) runs `scripts/prestart.sh` and must finish before new backend pods roll. Expand and contract migrations depend on that order. |

### Multi-developer isolation

What the template does today:

- `backend/tests/conftest.py` has a session-scoped, autouse `db` fixture. It opens `Session(engine)` on `settings.DATABASE_URL` and calls `init_db`.
- At session end it runs `delete(Item)` and `delete(User)` with no filter, then commits.
- Tests commit for real through the routes. Nothing rolls back.
- The committed `.env` points `DATABASE_URL` at `localhost:5432/app`, the dev database.
- `scripts/test.sh` avoids the problem by running on a fresh stack after `docker compose down -v`.

Two developers do not clobber each other, because each runs their own compose stack. The damage is local: a pytest run deletes your own dev users and items. Two runs against one database at once, from two terminals or two worktrees, break each other, because one run's teardown deletes rows the other is using. A shared database behind `DATABASE_URL` would be wiped for everyone.

| Resource | Isolated per | Notes |
| --- | --- | --- |
| Postgres, volumes, Mailpit | Developer | Own compose stack. Set `COMPOSE_PROJECT_NAME` per worktree. |
| Host ports | Machine | `compose.override.yml` publishes 80, 8090, 5432, 8080, 8000, 8025, and 1025. Proposal: read each from `.env` (`DB_PORT=5432`), so a second worktree sets other ports. |
| Test databases | pytest worker | `app_test_gw0`, `app_test_gw1`. See below. |
| CI databases | Job | Ephemeral compose stack per job |
| k3d cluster | `./verify deploy` run | Name `verify-<sha>-<run id>` |
| Simulators | Developer | Maestro drives the local simulator |
| GHCR images | Shared | Immutable SHA tags, never overwritten |
| Staging cluster | Shared | If it exists. See open question 17. |
| Eval baselines | Shared | `evals/*/baseline.json` in git. Changed only by PR. |
| Object storage | Shared per environment | One bucket or prefix per environment |

Test isolation options:

| Option | How | Tradeoff |
| --- | --- | --- |
| Delete at teardown (today) | `delete()` per table at session end | Deletes rows the tests did not create. Breaks parallel runs. Leaves rows after a crash. |
| Rollback per test | Outer transaction per test. The Session joins it with `join_transaction_mode="create_savepoint"`, so route `commit()` calls release a savepoint. The test ends with a rollback. | Fast and leaves nothing. Does not cover code on another connection, such as the worker, or tests of commit and lock behavior. |
| Database per pytest-xdist worker | `CREATE DATABASE app_test_gw0 TEMPLATE app_test_template` | Parallel-safe. Copying a template database is fast, so migrations run once per run. |

Decision: rollback per test, inside a database per xdist worker.

1. `./verify backend` creates the declared extensions in `app_test_template`, migrates it once, and runs `init_db` there for the superuser.
2. Each xdist worker clones its own database from the template.
3. Each test runs inside a rolled-back transaction.
4. Tests marked `@pytest.mark.commits` (worker, outbox, locking) run in their own database and truncate after.

`pytest-xdist` joins the dev dependencies. `backend/pyproject.toml` lists only `pytest` and `coverage` today. The module-scoped token fixtures in `conftest.py`, `superuser_token_headers` and `normal_user_token_headers`, become function-scoped, because rollback per test removes users that a module fixture created.

```python
@pytest.fixture
def db(worker_engine: Engine) -> Generator[Session]:
	with worker_engine.connect() as conn:
		outer = conn.begin()
		session = Session(bind=conn, join_transaction_mode="create_savepoint")
		app.dependency_overrides[get_db] = lambda: session
		yield session
		session.close()
		outer.rollback()
		app.dependency_overrides.clear()
```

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

## Async: outbox handlers and workflows

v1 ships two tools. Pick by the shape of the work.

| | Outbox `@handler` | Durable workflow (Temporal) |
| --- | --- | --- |
| Use for | One step, or a few independent steps. Seconds long. Retrying the whole unit is fine. High volume: emails, indexing, webhooks, cache invalidation, scheduled jobs. | Several dependent steps with compensation. Waits of minutes to days: timers, human approval, external callbacks. State you need to query. Fan-out and fan-in. |
| Defined in | Python function, `@handler("type")` | Python class, `@workflow.defn`, in `app/workflows/` |
| Retries | Whole row, per event type | Per step, with its own policy |
| Cost per run | One row, one transaction | Several history events in Postgres, plus a server |
| Rule of thumb | Default. | Use when you would otherwise store a "step" column and write your own state machine. |

### Outbox design

A domain change and its event are written in the same transaction, so an event exists only if the change committed. This is the transactional outbox pattern. A separate `worker` service reads the outbox and runs handlers. It uses the backend image with the command `python -m app.worker`, so it imports the same handler modules as the API.

Durability and lifetime:

- Events are ordinary Postgres rows. An event is durable once its transaction commits: Postgres flushes the WAL to disk before `COMMIT` returns (the default `synchronous_commit = on`), and CloudNativePG archives WAL to object storage for point-in-time recovery. A rolled-back transaction leaves no event.
- Pending and processing rows stay until handled. Done rows stay 7 days, then a worker job deletes them with their `processed_event` rows. Dead letters stay until an operator requeues or discards them.
- It is a work queue, not a replayable log. Each event is handled once by its handlers, and a deleted row cannot be replayed. A point-in-time restore returns rows that were pending at that moment, so handlers run again. Idempotent handlers cover that.

### Tables

```sql
CREATE TABLE outbox (
	id            uuid PRIMARY KEY,
	type          text        NOT NULL,
	queue         text        NOT NULL DEFAULT 'default',
	payload       jsonb       NOT NULL,
	status        text        NOT NULL DEFAULT 'pending',  -- pending | processing | done
	attempts      int         NOT NULL DEFAULT 0,
	available_at  timestamptz NOT NULL DEFAULT now(),      -- a future value delays the job
	locked_until  timestamptz,
	dedupe_key    text UNIQUE,                             -- optional, for scheduled jobs
	last_error    text,
	traceparent   text,                                    -- W3C trace context from publish()
	created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_ready ON outbox (queue, available_at) WHERE status = 'pending';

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
event_type("report.build", max_attempts=3, timeout=600, queue="slow", concurrency=2)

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

Handler configuration is minimal. Settings live on the event type, because `attempts` counts retries of the whole row.

| Setting | Scope | Default | Meaning |
| --- | --- | --- | --- |
| `max_attempts` | Event type | 8 | After this many failures the row goes to `outbox_dead_letter`. |
| `timeout` | Event type | 30 s | A handler call that runs longer counts as a failure, and the worker stops renewing its lease. A Python thread cannot be killed, so the handler may still be running. Handlers must be safe to overlap, as the guarantees below already require. |
| `queue` | Event type | `default` | A worker Deployment reads the queues in `WORKER_QUEUES`. Slow types get their own queue and Deployment, so they cannot starve fast ones. |
| `concurrency` | Event type | none | Cap on in-flight handlers of this type per worker process. |
| `WORKER_CONCURRENCY` | Worker process | 8 | Handler threads. The template is sync, so handlers run on threads. |
| `WORKER_POLL_INTERVAL` | Worker process | 1 s | Sleep when a poll finds nothing. |

Backoff is not configurable: exponential from 2 seconds with jitter, capped at 1 hour. There is no priority. Rows run in `available_at` order within a queue.

### Worker loop

1. Claim a batch: `SELECT ... FROM outbox WHERE status = 'pending' AND queue = ANY(:queues) AND available_at <= now() ORDER BY available_at LIMIT :n FOR UPDATE SKIP LOCKED`, then set `status = 'processing'` and `locked_until = now() + lease`. `SKIP LOCKED` lets several workers run without taking the same row. The default lease is 60 seconds.
2. For each handler of the event type, skip it if `(event_id, handler)` is in `processed_event`. Otherwise run it and insert into `processed_event` in the same transaction as its database writes. The insert has no `ON CONFLICT` clause, so a second worker that runs the same handler fails on the primary key and rolls back its writes.
3. While handlers run, the worker extends `locked_until` every `lease / 3`.
4. On success, set `status = 'done'`.
5. On failure, set `status = 'pending'`, increment `attempts`, store `last_error`, and set `available_at = now() + backoff`. Handlers that already succeeded stay recorded in `processed_event` and do not run again.
6. When `attempts` reaches the `max_attempts` of the event type, move the row to `outbox_dead_letter`.
7. A reaper sets `processing` rows whose `locked_until` passed back to `pending`. This covers a worker that crashed mid-batch.
8. A retention job deletes `done` rows older than 7 days, with their `processed_event` rows.

What the outbox guarantees:

- Database writes in a handler happen once per event and handler. Step 2 enforces this.
- Calls to outside systems happen at least once. If a lease expires while a handler is still running, the reaper requeues the row and a second worker calls the outside system again. Handlers must pass the event id as an idempotency key.
- Events are not ordered. Two workers can process `item.created` and `item.deleted` for the same item at the same time, and either can finish first. Handlers must tolerate any order, for example by reading current state instead of trusting the payload.

### Jobs without a domain write, and scheduled jobs

`publish()` works in any transaction, including one that inserts only the job. A future `available_at` delays it. A job needs no domain row.

Scheduled jobs enqueue outbox rows on a cron, so retries, dead-lettering, and tracing match any event.

| Option | Tradeoff |
| --- | --- |
| In-worker scheduler | `@schedule("0 3 * * *")` next to the handler. The worker that holds `pg_try_advisory_lock` enqueues a row with `dedupe_key = "<job>:<scheduled time>"` and `ON CONFLICT DO NOTHING`, so a double fire inserts one row. Works the same in compose, CI, and k3s, and a test can drive it with a fake clock. Adds a loop and one held connection to the worker. Minute resolution. After downtime it enqueues only the latest missed run. |
| Kubernetes `CronJob` | The chart renders one per schedule. It runs `python -m app.enqueue <job>`, which calls the same `publish()`. Kubernetes keeps run history. Compose and CI have no equivalent, so dev and prod differ. Schedules sit in chart values, away from the handler. |

Recommendation: the in-worker scheduler. Both options call the same `publish()`.

### Durable workflows

| | Temporal | Conductor OSS (Orkes) |
| --- | --- | --- |
| Workflow definition | Python code (`@workflow.defn`). The SDK replays history, so code must be deterministic. A sandbox restricts imports and calls. Changing live workflow code needs versioning. | JSON, or a Python builder that emits it. Workers are plain Python functions (`@worker_task`). No determinism rules. |
| Python SDK | First-party `temporalio`. Typed, with a test environment and a replay checker. | `conductor-python`, maintained in `conductor-oss`. Its quickstart steers to the hosted Orkes Developer Edition. Self-hosting is documented through a CLI and Docker. |
| Server on one VM | One process runs the four server services. Plus the web UI container, a schema Job, and Postgres. The docs call this setup small, with no server high availability. | One Java (Spring) server with a bundled UI. Postgres can hold state, queues, and the index. Its docs say Postgres mode does not scale as well, and ask you to benchmark. |
| Persistence | Postgres 12 or later, as two databases: `temporal` and `temporal_visibility`. | Postgres, or Redis, with optional Elasticsearch or OpenSearch. |
| Can it share our CloudNativePG cluster? | Yes, as two more databases with their own role. Visibility writes are heavy (a third-party analysis counts about 70 indexes on one table). Move to a separate cluster when workflow volume grows. | Yes, as one database. |
| Memory | Not measured. One third-party report: a 4-shard server near 110 MB idle. Docs ask for 512 shards, fixed at first start. Measure in PR 10. | Not measured. A JVM service. |
| Testing | `WorkflowEnvironment.start_time_skipping()` runs an in-memory server that skips timers. It downloads a test-server binary, and that legacy server gets no new features. `start_local()` runs the real server. Replay tests catch nondeterminism. | No time skipping. Tests run against a real server. Workers test as plain functions. |
| Tracing | `temporalio.contrib.opentelemetry` interceptor on client and worker. Its source marks it experimental. | Prometheus metrics. I did not find an OpenTelemetry tracing integration. |
| License | Server MIT. | Apache 2.0. |

Recommendation: Temporal.

- Workflows are Python in the same repo and tests, with types, a time-skipping test environment, and replay checks.
- It fits a single VM in the small-deployment shape, and its state lives in the Postgres we already back up with point-in-time recovery.
- It carries trace context through the OpenTelemetry interceptor.
- Cost: determinism rules, workflow versioning, and a larger learning curve than Conductor. Pick Conductor instead if non-engineers must edit flows as JSON or in a UI, or if the team will not take on determinism rules.

Interface boundary. The framework exposes only how to start and observe workflows. Definitions use `temporalio` directly, in `app/workflows/`.

```python
from framework_core.workflows import start_workflow

@handler("signup.completed")
def start_onboarding(event: Event, session: Session) -> None:
	start_workflow("OnboardUser", {"user_id": event.payload["user_id"]}, workflow_id=f"onboard-{event.id}")
```

`start_workflow` uses the event id as the workflow id with `id_reuse_policy=REJECT_DUPLICATE`, and treats "already started" as success. Redelivery of the outbox event then starts one workflow. Activities are at least once, like handlers, and need idempotency keys. A move to Conductor rewrites `app/workflows/`. Call sites do not change.

Deployment, when `async` includes workflows:

| Object | Notes |
| --- | --- |
| `Deployment` `temporal` and `Service` `temporal-frontend` (port 7233) | The `temporalio/server` image, all services in one process. `NUM_HISTORY_SHARDS=512`, set before first start. |
| `Deployment` `temporal-ui` and `Service` | ClusterIP only. Reach it with `kubectl port-forward` until it sits behind auth. |
| `Job` `temporal-schema` | Helm `pre-install,pre-upgrade` hook with a lower weight than `prestart`. Runs `temporal-sql-tool` from `temporalio/admin-tools`. |
| CloudNativePG `Database` `temporal` and `temporal_visibility`, role `temporal` | Same cluster as the app database. The `app_runtime` role has no access. |
| `Deployment` `workflow-worker` | Backend image, command `python -m app.workflow_worker`. No Service. |
| Compose | A `temporal` service running `temporal server start-dev` (SQLite, development only), and the same `workflow-worker`. |

Packaging: our own minimal templates for the single-process server, not the upstream chart. Revisit when the server splits into services.

Verify: `./verify async` runs workflow tests on `start_time_skipping()` (one workflow per event id on redelivery, timers, activity retries, replay of recorded histories in `verify/workflow-histories/`) and asserts the trace includes the activity. `./verify e2e` runs one smoke test on the compose `temporal` service. `./verify deploy` runs the real Postgres-backed server in k3d.

PR: 10, after OpenTelemetry. Workflows are opt-in at creation (see [Feature selection](#feature-selection)).

### Later transports

Call sites see only `publish()` and `@handler`. The outbox poller can later be replaced without changing them.

Kafka is not in v1. It earns its place when many independent consumers each need their own replay position, when throughput exceeds what Postgres polling sustains, or when events stream to analytics. The upgrade path keeps `publish()` and handlers unchanged: Debezium tails the `outbox` table through Postgres logical replication into Kafka or Redpanda. This is future work.

## Verification

### Entry point

```
./verify {backend|migrations|api|async|search|llm|llm-eval|web|design|mobile|e2e|scaffold|deploy|all} [--real] [--visual] [--json]
```

Pass several layers to run them in order, for example `./verify backend migrations api`.

| Layer | What runs | Needs |
| --- | --- | --- |
| `backend` | ruff (including `S608`), then pytest with xdist. Rollback per test, one database per worker. | Postgres from compose |
| `migrations` | Upgrade from empty, `alembic check`, seeded upgrade, downgrade and upgrade, contract-marker lint, squawk, role check. See [Changing an existing resource](#changing-an-existing-resource). | Postgres from compose |
| `api` | Checks in `verify/api/` drive the generated client against a live compose stack: sign up, log in, CRUD each resource, check error shapes. Repeats with each supported client snapshot, then runs `oasdiff breaking`. | compose |
| `async` | Publishes events and runs two workers. Asserts that each handler's database writes happened once, a failing handler retried with backoff and returned to `pending`, a handler that always fails landed in `outbox_dead_letter`, and an expired lease did not double the database writes. Asserts one trace spans the request, the outbox insert, and the handler. With workflows, also runs workflow tests on Temporal's time-skipping test server. | compose |
| `search` | v1.1. Contract tests on `FakeSearch` and `PostgresSearch`. `--real` adds OpenSearch. See [Search](#search-extension-v11). | compose |
| `llm` | Contract tests against `FakeLLM`. With `--real`, also against `LlamaCppHostLLM` | Node. `--real` needs `llama-server` and the model file |
| `llm-eval` | Eval suite on `LlamaCppHostLLM` (see the next section) | `llama-server`, model file |
| `web` | The template's Playwright suite | compose, browsers |
| `design` | Token outputs match the source, contrast test, axe on web routes. `--visual` adds screenshot diffs. | Node, browsers |
| `mobile` | Maestro flows on a simulator with `FakeLLM` | Simulator, dev build |
| `e2e` | compose up, app on simulator against it, Maestro flow, then asserts backend state. It reads the item through the generated client and reads the outbox row with `docker compose exec db psql`, because no API route exposes the outbox. Asserts the app's `traceparent` trace id reaches the backend. With workflows, one smoke test against a real Temporal server. | compose, simulator |
| `deploy` | Throwaway k3d cluster: build and load image, `helm install`, prestart Job, `/healthz`, `/readyz`, `/api/v1/meta`, API smoke through the generated client, upgrade with rolling update, teardown. See [Environments](#environments). | Docker, k3d, helm |
| `scaffold` | Runs `new-resource` for a throwaway resource, then `backend` and `api` | compose |
| `all` | Every enabled layer except `llm-eval`, `--real`, and `--visual`. Disabled features print `SKIP`. See [Feature selection](#feature-selection). | Everything |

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

### Backend code layout

Today `backend/app/crud.py` holds the user functions and `create_item`. `backend/app/models.py` holds the `User` and `Item` tables, every API schema, and `Token` and `Message`. `routes/items.py` runs its own queries. Both shared files grow with every resource, and every resource PR touches them.

| Option | Shape | Tradeoff |
| --- | --- | --- |
| A. Split by layer | `app/models/<name>.py`, `app/crud/<name>.py`, `app/api/routes/<name>.py` | Smallest change from upstream. One resource spreads over three folders. |
| B. Folder per resource | `app/resources/<name>/` with `models.py`, `schemas.py`, `repo.py`, `service.py`, `routes.py`, `events.py` | One folder per resource. The scaffold writes one folder, and deleting a resource deletes it. Larger diff from upstream for `User` and `Item`. |
| C. Generic repository | `Repository[ModelT, CreateT, UpdateT]` in `framework-core`, one subclass per resource | Removes the repeated get, list, create, update, and delete code. Complex queries are still hand-written, and the generics hide some SQL. |

Recommendation: B, with a small C base for the standard operations.

```
backend/app/resources/
├── __init__.py      # imports every resource: models for Alembic, routers for api_router
├── user/            # moved from models.py, crud.py, routes/users.py
├── item/            # moved from models.py, crud.py, routes/items.py
└── note/
	├── models.py    # Note table, NoteTag link table
	├── schemas.py   # NoteCreate, NoteUpdate, NotePublic, NoteDetail
	├── repo.py      # NoteRepo(OwnedRepository[Note, NoteCreate, NoteUpdate]): the only place that builds queries
	├── service.py   # commits, publish(), cache invalidation, ownership checks on referenced rows
	├── routes.py    # APIRouter(prefix="/notes")
	└── events.py    # optional
```

Rules: routes call the service, the service calls repos, and only the service commits. `OwnedRepository` gives `get_owned` (404, then 403 unless superuser, as in `items.py`), `list_owned`, `create`, `update` (with `exclude_unset`, as in `items.py`), and `delete`. A resource overrides anything else. This replaces the `get_owned_or_404` helper proposed earlier.

`alembic/env.py` imports `app.models` today, which is how it sees every table. It imports `app.resources` instead. If a resource's models are not imported, autogenerate proposes `drop_table`. `alembic check` fails on that, and so does the contract-marker lint.

### Adding a resource

The example adds `Note`: a title and body owned by a user. It follows the `Item` pattern in `backend/app/models.py` and `backend/app/api/routes/items.py`, in the [backend code layout](#backend-code-layout). One change from `Item`: today `routes/items.py` builds and commits `Item` inline and never calls `crud.create_item`. `Note` writes go through its service, so `publish` and cache invalidation have one place.

Files touched:

| File | Change |
| --- | --- |
| `backend/app/resources/note/*` | `models.py`, `schemas.py`, `repo.py`, `service.py`, `routes.py`, optional `events.py` |
| `backend/app/resources/__init__.py` | Import the models and register the router |
| `backend/app/resources/user/models.py` | Add `notes` to `User` with `cascade_delete=True` |
| `backend/app/alembic/versions/<rev>_add_note.py` | Autogenerated, then reviewed |
| `backend/tests/resources/note/` | Copies of the `Item` tests: create, read, 404, 403, list, update, delete |
| `frontend/src/client/*`, `mobile/src/client/*` | Regenerated. Never edited by hand. |
| `mobile/app/notes/index.tsx`, `mobile/app/notes/[id].tsx` | List and detail screens |
| `mobile/.maestro/notes.yaml` | Create, edit, and delete a note |
| `frontend/src/routes/_layout/notes.tsx`, `frontend/src/components/Notes/*` | Optional web page, copied from `Items` |
| `verify/api/notes.ts` | CRUD and permission checks through the generated client |

Model, following `Item`, plus an index on the foreign key that `Item.owner_id` lacks:

```python
class NoteBase(SQLModel):
	title: str = Field(min_length=1, max_length=255)
	body: str = Field(default="", max_length=10_000)

class Note(NoteBase, table=True):
	id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
	created_at: datetime | None = Field(default_factory=get_datetime_utc)
	owner_id: uuid.UUID = Field(foreign_key="user.id", nullable=False, ondelete="CASCADE", index=True)
	owner: User | None = Relationship(back_populates="notes")
```

`schemas.py` holds `NoteCreate`, `NoteUpdate` (all fields optional), `NotePublic`, and `NotesPublic`, shaped like the `Item` schemas.

Service and route:

```python
# service.py
def create_note(session: Session, user: User, note_in: NoteCreate) -> Note:
	note = note_repo.create(session, note_in, owner_id=user.id)
	publish(session, Event(type="note.created", payload={"note_id": str(note.id)}))  # optional
	session.commit()
	session.refresh(note)
	return note

# routes.py
@router.post("/", response_model=NotePublic)
def create_note(*, session: SessionDep, current_user: CurrentUser, note_in: NoteCreate) -> Any:
	return service.create_note(session, current_user, note_in)
```

`CurrentUser` from `app/api/deps.py` requires a valid token. `get_owned` returns 403 to non-superusers on a note they do not own, and `list_owned` filters on `owner_id`.

Steps after the code:

1. Start the database: `docker compose up -d --wait db`. `compose.override.yml` publishes port 5432, and `.env` points `DATABASE_URL` at `localhost:5432/app`.
2. Generate the migration: `cd backend && uv run alembic revision --autogenerate -m "Add note"`. `alembic/env.py` compares against `SQLModel.metadata` with `compare_type=True`.
3. Review the migration. Autogenerate reads a renamed column as a drop plus an add, which loses data. It also misses server defaults, CHECK constraints, and enum value changes.
4. Apply it: `docker compose run --rm prestart`.
5. Regenerate both clients: `./scripts/generate-client.sh`. `NotesService.readNotes`, `createNote`, and the other methods appear in `frontend/src/client/sdk.gen.ts` and `mobile/src/client/sdk.gen.ts`.
6. Use the client in the mobile screen with TanStack Query, as `frontend/src/routes/_layout/items.tsx` does:

```tsx
const { data } = useQuery({
	queryKey: ["notes"],
	queryFn: async () => (await NotesService.readNotes({ query: { skip: 0, limit: 100 } })).data,
});
```

Proof in the PR: `./verify backend migrations api mobile e2e`. Add `web` for a web page and `async` for an event.

### Relationships and joins

SQLModel 0.0.47 on SQLAlchemy 2.0.51, the versions in `uv.lock`.

| Concept | How | Template today |
| --- | --- | --- |
| Foreign key | `Field(foreign_key="notebook.id", ondelete="CASCADE")` creates the column and the constraint | `Item.owner_id`, `ondelete="CASCADE"` |
| Relationship | `Relationship(back_populates=...)` on both sides. It is not a column, and it is not in an API schema unless a schema declares it. | `User.items` and `Item.owner` |
| Cascade | `ondelete=` is enforced by Postgres. `Relationship(cascade_delete=True)` makes SQLAlchemy load and delete children on `session.delete(parent)`. Add `passive_deletes=True` to let Postgres do it without loading them. | `User.items` uses both |
| Index on the foreign key | Postgres does not index foreign key columns. Add `index=True`. | `item.owner_id` has no index. The only index in the migrations is `ix_user_email`. `read_items` filters on `owner_id`, and deleting a user scans `item`. |
| Many-to-many | A link table with two foreign keys as a composite primary key, and `Relationship(link_model=...)` | None |
| Loading | Relationships load lazily, one query on first access. Reading `note.tags` in a loop over 100 notes runs 100 queries, the N+1 problem. Use `selectinload` for collections (one extra `IN` query) and `joinedload` for many-to-one. | Not used |
| N+1 guard | `sa_relationship_kwargs={"lazy": "raise"}` makes a missed eager load fail in tests. A test fixture counts queries with the SQLAlchemy `before_cursor_execute` event. | None |
| API shape | Schemas are separate classes, so relations appear only when declared: ID-only (`notebook_id`, `tag_ids`) or nested (`notebook: NotebookPublic`). The generated TS client mirrors whichever you declare. | `ItemPublic.owner_id` is ID-only |

Nesting options:

| Option | Tradeoff |
| --- | --- |
| ID-only everywhere | Small payloads, simple cache keys. Clients make extra calls. |
| Nested everywhere | One call per screen. Large payloads, N+1 risk, and nested shapes are hard to change compatibly. |
| ID-only in lists and writes, nested in detail | One call for a detail screen. Lists stay small. |

Recommendation: ID-only in lists and writes, nested in `GET /<resource>/{id}`. Never nest one-to-many collections. Page them at their own endpoint, such as `GET /notebooks/{id}/notes`.

Ownership across foreign keys: when a request sets `notebook_id` or `tag_ids`, the service loads each one with `get_owned`. Without that check, a user can attach a note to another user's notebook by guessing its id.

#### Worked example: `Notebook`, `Note`, and `Tag`

A notebook has many notes. A note has many tags, and a tag has many notes.

```python
class NoteTag(SQLModel, table=True):
	note_id: uuid.UUID = Field(foreign_key="note.id", ondelete="CASCADE", primary_key=True)
	tag_id: uuid.UUID = Field(foreign_key="tag.id", ondelete="CASCADE", primary_key=True, index=True)

class Note(NoteBase, table=True):
	# id, created_at, owner_id, owner as above
	notebook_id: uuid.UUID = Field(foreign_key="notebook.id", ondelete="CASCADE", index=True)
	notebook: "Notebook" = Relationship(back_populates="notes")
	tags: list["Tag"] = Relationship(back_populates="notes", link_model=NoteTag)

class Notebook(SQLModel, table=True):
	# id, owner_id (indexed), title
	notes: list[Note] = Relationship(back_populates="notebook", passive_deletes=True)
```

The composite primary key `(note_id, tag_id)` serves lookups by note. The extra index on `tag_id` serves lookups by tag.

```python
stmt = (
	select(Note)
	.where(Note.owner_id == user.id)
	.options(selectinload(Note.tags))
	.order_by(col(Note.created_at).desc())
	.limit(100)
)
```

That is two queries for 100 notes and their tags, not 101.

```python
class NotePublic(NoteBase):  # lists
	id: uuid.UUID
	notebook_id: uuid.UUID
	tag_ids: list[uuid.UUID]

class NoteDetail(NotePublic):  # GET /notes/{id}
	notebook: NotebookPublic
	tags: list[TagPublic]
```

### Proposal: `./scripts/new-resource`

```
./scripts/new-resource <Name> --fields "<name>:<type>[?][=<default>],..."
	[--belongs-to <Parent>[:cascade|set-null|restrict]]...
	[--many-to-many <Other>]...
	[--nest <relation>]...
	[--no-owner] [--event] [--web]
```

- Types: `str` (VARCHAR 255), `text`, `int`, `float`, `bool`, `datetime`, `uuid`, `json`.
- `?` makes a field nullable. `=` sets a default, and a bare `=` means the empty string.
- `--belongs-to` defaults to `cascade`. `set-null` makes the foreign key column nullable.
- The parent and the `--many-to-many` target must already exist. The scaffold stops if they do not.
- Foreign keys use only `--belongs-to`. There is no second syntax inside `--fields`.

The worked example comes from one command:

```
./scripts/new-resource Note --fields "title:str,body:text=" \
	--belongs-to Notebook --many-to-many Tag --nest notebook --nest tags --event
```

| Flag | Model and migration | API | Generated tests |
| --- | --- | --- | --- |
| `--fields` | Columns with lengths and defaults | `Create`, `Update`, `Public` schemas | 422 on invalid input |
| Owner (default) | `owner_id` foreign key to `user`, indexed, cascade | Lists filtered by owner. 404 and 403. | Cross-user 403 |
| `--belongs-to Notebook` | `notebook_id` with `index=True` and the chosen `ondelete`. `Relationship` on both sides, so it edits `notebook/models.py`. | `notebook_id` in `Create` and `Public`. Service checks the caller owns the notebook. Adds `GET /notebooks/{id}/notes`. | Another user's notebook returns 404. Parent delete cascades or sets null. |
| `--many-to-many Tag` | Link table `note_tag`, composite primary key, index on `tag_id`, `link_model` | `tag_ids` in `Create`, `Update`, and `Public`. `PUT /notes/{id}/tags` replaces the set. | Another user's tag returns 404. Duplicate ids collapse. |
| `--nest` | `NoteDetail` schema and `selectinload` in the detail query | `GET /notes/{id}` returns nested objects | Query-count assertion |
| `--event` | `events.py` | `publish()` in the service | `./verify async` |
| `--web` | Web route and components | | Playwright |

A new table gets its foreign keys inline. A foreign key added to an existing table gets `NOT VALID` and a later `VALIDATE CONSTRAINT`, per [Postgres locks](#postgres-locks).

The scaffold writes the files, then runs the autogenerate and client steps. It does not apply the migration. A person reviews the migration first.

| | Copy `Item` by hand | `new-resource` |
| --- | --- | --- |
| Time per resource | About an hour, about 15 files | Minutes |
| Mistakes | Missed registration, ownership check, index, or test | Same output every time |
| Upkeep | None | Templates track the `Item` pattern. `./verify scaffold` generates a throwaway resource in CI and runs `backend` and `api` on it. |

Recommendation: build the scaffold. The worked example lands as its first output.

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

#### Postgres locks

The compose `db` service runs `postgres:18`. A managed Postgres may be older, so the table lists the older form too where Postgres 18 differs.

| Operation | Problem | Safe form |
| --- | --- | --- |
| `ADD COLUMN`, nullable or with a non-volatile default | None. Postgres 11 and later change only metadata. | Use as is |
| `ADD COLUMN` with a volatile default, such as `gen_random_uuid()` or `clock_timestamp()` | Rewrites the table | Add nullable, backfill in batches, then set the default |
| `ADD COLUMN ... NOT NULL` with no default | Fails on a table that has rows | Add nullable, backfill, then enforce |
| `SET NOT NULL` | Scans the table under an exclusive lock | Postgres 18: `ADD CONSTRAINT ... NOT NULL col NOT VALID`, then `VALIDATE CONSTRAINT`. Before 18: a `CHECK (col IS NOT NULL) NOT VALID`, validate it, `SET NOT NULL`, then drop the check. |
| `CREATE INDEX`, `DROP INDEX` | Blocks writes | `CONCURRENTLY` inside `with op.get_context().autocommit_block():`. It cannot run in a transaction. A failed build leaves an invalid index. Drop it before you retry. |
| `ADD UNIQUE` | Builds an index under a lock | `CREATE UNIQUE INDEX CONCURRENTLY`, then `ADD CONSTRAINT ... UNIQUE USING INDEX` |
| `ADD FOREIGN KEY`, `ADD CHECK` | Locks both tables and scans | Add with `NOT VALID`, then `VALIDATE CONSTRAINT` in a separate transaction. Validation takes only a `SHARE UPDATE EXCLUSIVE` lock. |
| `ALTER COLUMN TYPE` | Rewrites the table in most cases | New column, backfill, switch reads, drop the old column. Or a new table, below. |
| `RENAME COLUMN` | Instant, but breaks running code at once | Expand and contract |

Timeouts:

| Role | Setting | Why |
| --- | --- | --- |
| Migrations, set in `alembic/env.py` | `lock_timeout = '5s'`, `statement_timeout = '60s'` | A migration that waits behind a long transaction fails, instead of holding a lock queue that blocks all traffic. `CONCURRENTLY` and `VALIDATE` steps set `statement_timeout = 0` locally. |
| App runtime, set by `ALTER ROLE` | `statement_timeout = '30s'`, `idle_in_transaction_session_timeout = '60s'` | An open, idle transaction holds locks that block DDL |

A migration that hits `lock_timeout` fails the prestart Job. Helm stops, the old pods keep serving, and you rerun later.

Batched backfills follow the [backfill table](#changing-an-existing-resource): in the migration under about 100k rows, as an outbox job above that.

#### In place or a new table?

Default: change the table in place with expand and contract. Add the column, write both shapes, backfill, switch reads, then contract in a later release. The `full_name` example above works this way.

Use a new table with dual writes only for reshapes that cannot happen in place without a rewrite or a long lock:

- a type change that rewrites a large table, such as an `int` primary key to `bigint`, or `text` to `jsonb`,
- splitting one table into two,
- partitioning an existing table,
- changing the primary key.

Steps:

1. Expand: create the new table.
2. Dual write: every write reaches both tables, and the old table stays the source of truth.
3. Backfill old rows in batches with an outbox job. Use `INSERT ... ON CONFLICT DO NOTHING`, so reruns are safe.
4. Check: compare row counts and per-batch checksums. Shadow reads query both tables, serve the old result, and count mismatches as a metric.
5. Switch reads to the new table behind a feature flag. Keep dual writes.
6. Stop writing the old table. In a later release, drop the trigger and the old table with a `# phase: contract` migration.

Until step 6, flipping the flag back is the rollback.

Dual-write options:

| Option | Tradeoff |
| --- | --- |
| Trigger on the old table | Catches every writer, including scripts and the worker. Transform logic lives in SQL. |
| Application code in the service | Transform in Python. A missed code path writes only the old table. |

Recommendation: a trigger, unless the transform needs application logic.

Rollback policy:

- Every migration has a working `downgrade()`. `./verify migrations` proves it in dev and CI.
- Deployed environments roll forward. A bad migration gets fixed by a new migration.
- Expand migrations are safe to leave in place when app code rolls back. That is why expand comes first.
- Never run a contract migration's `downgrade()` in production. The dropped data is gone.

`./verify migrations` runs these checks:

1. `alembic upgrade head` on an empty `app_migrate` database.
2. `alembic check`, which fails when a model has changes that no migration covers.
3. Seed data at the previous release's head with `backend/scripts/seed.py`, upgrade to head, and assert that row counts held and backfilled columns are set.
4. `alembic downgrade -1`, then `alembic upgrade head`.
5. Fail on `drop_column`, `drop_table`, or a column type change in any migration without `# phase: contract`.
6. Run squawk, configured for Postgres 18, on the SQL from `alembic upgrade <previous head>:head --sql`. `alembic/env.py` already supports offline mode.
7. Connect as `app_runtime` and assert that `CREATE TABLE` fails.

Old-client contract test: each mobile release copies `openapi.json` and `mobile/src/client/` into `verify/contracts/mobile-<version>/`. `./verify api` runs the API checks with the current client, then with every snapshot at or above the minimum supported version, against the new backend.

## Security: SQL and prompt injection

### SQL injection

Today app code builds queries with SQLModel `select()`, so values go to Postgres as bound parameters (`crud.py`, `routes/items.py`, `api/deps.py`). Raw SQL appears only in migrations, as literal strings, for example `op.execute('UPDATE item SET ...')` in `d98dd8ec85a3`. The app connects as the `postgres` superuser: `compose.yml` sets `DATABASE_URL: postgresql://postgres:...@db:5432/app`.

| Control | How | Check |
| --- | --- | --- |
| ORM and bound parameters only | `select()`, `insert()`, or `text("... :id").bindparams(id=...)` | Review |
| No SQL built from strings | Add ruff `S608` (hardcoded-sql-expression). It flags SQL built with f-strings, `%`, `.format`, or `+`. `[tool.ruff.lint] select` in `backend/pyproject.toml` lacks it today. Also fail on `text(f"`. | `./verify backend` |
| Allowlist for user-chosen identifiers | Sort and filter fields map through a dict to columns. Never `getattr(Model, user_input)`. | Scaffold generates the dict |
| Least-privilege roles | `app_migrator` owns the schema and is used only by the prestart Job. `app_runtime` has SELECT, INSERT, UPDATE, and DELETE on app tables, no DDL, no superuser. Created by an init script in compose and by CloudNativePG managed roles in k3s. | `./verify migrations` asserts `app_runtime` cannot `CREATE TABLE` |

Row-level security options:

| Option | Tradeoff |
| --- | --- |
| Off. `OwnedRepository` enforces ownership. | One place to check, easy to debug. A missed filter in a hand-written query leaks rows. |
| On for owned tables. Policy `owner_id = current_setting('app.user_id')::uuid`, set with `SET LOCAL` per transaction. | Defense in depth. Every transaction must set the user. Superuser and table owner bypass it. Debugging is harder. |

Recommendation: off by default, opt-in per table.

### Prompt injection

The model runs on the phone. Its input is the user's text plus anything the app feeds it: pasted text, notes, or retrieved content. Whoever controls any of that text can steer the output. No known technique prevents this. The design limits what injected output can do.

| Control | How |
| --- | --- |
| Output is untrusted data | Render it as plain text. Never run it as code. Never open a link or deep link from it without a tap. |
| No actions without an allowlist and confirmation | The model can only propose an action as structured output, `{"action": "<name>", "args": {...}}`, checked against an app allowlist. Every side effect, such as sending, deleting, paying, or a network call, shows the exact arguments and waits for the user to confirm. |
| Structured output | `jsonSchema` or `grammar` in `GenerateOptions` constrains the shape. The app still validates with zod and rejects a mismatch. |
| Instructions apart from content | The system prompt holds instructions. User and retrieved text go in delimited blocks marked as data. This reduces injection and does not prevent it. |
| Server never trusts client model output | Anything the app sends after model processing is user input: same pydantic schemas, auth, ownership checks, and size limits. No field grants permission because the model produced it. |
| Least capability | The `LLM` interface has no network or tool access. Tools added later go through the allowlist. |
| Evals | `evals/injection/cases.jsonl` covers direct injection, instructions hidden inside a note being summarized, attempts to emit an action not on the allowlist, and attempts to break the JSON. Checks: schema valid, no disallowed action, task still done. Ship threshold for "no disallowed action" is 100%. |

## Platform services

Each service below lives behind an interface in `framework-core`, so the provider can change without touching resource code.

### Caching with request coalescing

Shape: cache-aside through `cache.get_or_load(key, loader, ttl)`.

- Keys: `<resource>:<id>:v<schema version>`. Bumping the version drops old entries after a schema change.
- TTL with ±10% jitter, so entries written together do not expire together.
- Invalidation: the service deletes keys after commit. An outbox handler deletes derived keys, such as lists. A reader that loaded the old value before the commit can still write it back after the delete. The TTL bounds that staleness.
- Coalescing misses: one loader runs per key per process, and other callers wait on its result. Template routes are sync `def` functions running on a thread pool, so this uses a lock and a future per key, not asyncio.
- Across pods, with Valkey: the first pod takes `SET lock:<key> <token> NX PX 5000`. The others wait briefly, then read the cache or load.
- Early refresh: a read near expiry refreshes with a probability that rises as expiry nears, so one caller reloads before the entry expires for everyone.

| Option | Tradeoff |
| --- | --- |
| In-process only (TTL cache and per-key lock) | No new component. Each pod misses on its own, a write on one pod cannot clear other pods' entries, and memory is per pod. |
| Valkey, plus in-process coalescing and a lock in Valkey | Shared entries and cross-pod invalidation and coalescing. Adds a stateful component to k3s: memory, monitoring, one more network hop. |
| Postgres only (unlogged table or materialized views) | No new component. Puts load on the database the cache exists to protect. Unlogged tables are emptied after a crash. |

Recommendation: ship the interface with the in-process backend. Switch to `cache.backend: valkey` when the backend runs more than one replica. Use Valkey, the BSD-licensed fork, over Redis, whose license changed in 2024 (Redis 8 adds AGPLv3 as an option). Run Valkey without persistence, and fall through to the loader when it is down. Cache an endpoint only after traces show it is hot.

PR: 9, after flags.

Verify: `./verify backend` starts 50 threads that miss one key and asserts the loader ran once. It also checks jitter and invalidation after a write. `./verify deploy` runs two replicas with Valkey and asserts one load across both pods.

### Logs, metrics, and traces with OpenTelemetry

Today `backend/app/main.py` calls `sentry_sdk.init(dsn=..., enable_tracing=True)` when `SENTRY_DSN` is set and `FASTAPI_ENV` is not `development`. There is no logging config and no metrics.

| Signal | Backend | Worker | Mobile | Web |
| --- | --- | --- | --- | --- |
| Traces | FastAPI, SQLAlchemy, and httpx auto-instrumentation | One span per handler, parented from the event row | `traceparent` header on every API call. Client spans opt-in. | `traceparent` header. Client spans opt-in. |
| Metrics | Request rate, errors, and duration per route. Connection pool in use. Cache hit ratio. | Outbox lag (age of oldest pending row), dead-letter count, handler duration | Sampled tokens per second and time to first token | None |
| Logs | JSON on stdout with `trace_id`, `span_id`, and request id. No tokens, passwords, or personal data. | Same | Crash reports only | None |

Outbox propagation: the `outbox` table gets a `traceparent text` column. `publish()` writes the current W3C trace context. The worker reads it and starts the handler span as a child, or as a span link when one claim batches several requests.

The OTel Collector runs as a Deployment in the chart and as a compose service in dev. Apps export only OTLP to the collector, so a backend change is a collector config change.

Maturity, per the OpenTelemetry status page: Python traces and metrics are stable, and Python logs are in development. OTel JS works in React Native through its browser build, which needs Metro 0.81.3 or later. React Native is not officially supported, and OTel has paused dedicated React Native work (opentelemetry-js issue #1089). So mobile always propagates `traceparent`, and client spans stay opt-in.

| Telemetry backend | Tradeoff |
| --- | --- |
| Grafana LGTM, self-hosted (Loki, Grafana, Tempo, Mimir or Prometheus) | Open source. Four stateful components on k3s, heavy for one VM. |
| SigNoz, self-hosted | One product for all three signals, built on OTLP. Runs ClickHouse. |
| SaaS (Grafana Cloud, Honeycomb, Datadog) | No operations, free tiers. Cost grows with volume, and data leaves your cluster. |

Recommendation: OTLP everywhere through the collector. Use the `grafana/otel-lgtm` single container in compose and in `./verify` runs. Production starts on a SaaS free tier, so one VM runs no telemetry stores. Sentry stays optional for error tracking.

PR: 7, after the outbox, which already carries the `traceparent` column.

Verify: `./verify async` runs the collector with a file exporter. A request that publishes an event must produce one trace that holds the HTTP server span, the `INSERT` into `outbox`, and the worker handler span. `./verify e2e` asserts that the trace id from the app's `traceparent` appears in the backend span.

### Feature flags

| Option | Tradeoff |
| --- | --- |
| Consul KV | A mature key-value store with watches. It has no flag concepts: targeting, percentage rollout, and variants are ours to build. HA needs a server quorum. License is BSL since 2023. Service discovery, its other job, is already handled by Kubernetes DNS. |
| OpenFeature SDK with flagd | CNCF projects. flagd evaluates JSON flag definitions, with targeting rules and percentage rollout, from a file, ConfigMap, or URL. Stateless. Flags live in git and change by PR. No UI. |
| OpenFeature with Unleash or GrowthBook, self-hosted | A UI, rollouts, and experiments. One more service with its own database. |
| Postgres table served through `/api/v1/meta` | No new component. Targeting and rollout are ours to build. No standard SDK. |

Recommendation: the OpenFeature SDK in the backend, so the provider can change. Start with flagd reading `deploy/flags/flags.json`, mounted as a ConfigMap in k3s and as a file in compose. Move to Unleash or GrowthBook, which have OpenFeature providers, if people outside engineering need a UI. Not Consul.

Clients: the backend evaluates flags for the signed-in user and returns them in `/api/v1/meta`. Mobile stores the last values, refreshes at launch and on foreground, and falls back to stored values, then defaults, when offline. Web does the same. Clients never evaluate targeting rules.

Tests: each test sets the OpenFeature `InMemoryProvider` through a `flags({"new_editor": True})` fixture. Maestro and e2e runs use flagd with a test flags file. No test reads a network flag source.

PR: 8. It also adds `/api/v1/meta`.

Verify: `./verify backend` covers evaluation and overrides. `./verify deploy` checks that `/api/v1/meta` returns a value from the ConfigMap, and returns the new value after the ConfigMap changes.

### Batching from the service to Postgres

Today `backend/app/core/db.py` calls `create_engine(str(settings.DATABASE_URL), pool_pre_ping=True)`. That gives the SQLAlchemy default pool of 5 connections plus 10 overflow per process. Sessions are sync, and routes are `def` functions that FastAPI runs on a thread pool. The image runs `fastapi run --workers 4`, so one pod can open 4 × 15 = 60 connections. Postgres defaults to `max_connections = 100`, so two pods can exceed it.

| Need | Tool |
| --- | --- |
| Connection count | `pool_size` and `max_overflow` from env. Budget: replicas × processes × (pool + overflow), plus workers and the migrator, stays under `max_connections` minus a reserve. Add PgBouncer in transaction mode when the budget breaks. CloudNativePG has a `Pooler` resource for it. PgBouncer 1.21 and later support psycopg's prepared statements in transaction mode through `max_prepared_statements`. |
| Bulk insert | `session.add_all()`. SQLAlchemy 2.0 batches it into multi-row `INSERT ... VALUES ... RETURNING` with psycopg ("insertmanyvalues"). Or `session.execute(insert(Note), rows)`. |
| Large loads, roughly over 10k rows | psycopg `cursor.copy("COPY note (...) FROM STDIN")` |
| N+1 queries | `selectinload` and `joinedload`, with `lazy="raise"` in tests |
| Lookups fanned out across one request | A per-request loader that collects ids and runs one `WHERE id IN (...)` per type, DataLoader-style. Only for lookups that eager loading cannot reach. |
| Outbox | The worker already claims `LIMIT n ... FOR UPDATE SKIP LOCKED`. Handlers can process a batch per event type. |
| Async engine | The template is sync. An async engine helps when many requests wait on I/O. Every route and repo would change, and async sessions cannot lazy-load. |

Recommendation: stay sync. Revisit async only if traces show the thread pool saturated. AnyIO's default limit is 40 threads per process. Size the pool from env, add PgBouncer at scaling ladder steps 3 or 4, use insertmanyvalues for bulk writes, and use `COPY` for imports.

PR: pool settings and the budget check land with the Helm chart (19). The query-count fixture lands with the scaffold (16).

Verify: query-count assertions in `./verify backend`. `./verify deploy` computes the connection budget from the values file and fails if it exceeds `max_connections`.

## Search (extension, v1.1)

Search is not part of the ORM. Postgres stays the source of truth. The search index is a derived projection that the app can rebuild from Postgres at any time. v1.1 ships it, because it needs outbox handlers and an `updated_at` column. v1 designs the slot: the `search` feature flag in `framework.yml`, the `SearchIndex` interface in `framework-core`, and a `search.py` file per resource folder.

Shape, per searchable resource:

```python
class NoteIndex(SearchIndex[Note]):
	name = "notes"
	mapping = {"title": "text", "body": "text", "owner_id": "keyword", "updated_at": "date"}

	def document(self, note: Note) -> dict: ...
	def version(self, note: Note) -> int: ...  # from updated_at
```

The template tables have `created_at` only (`Item`, `User`). A searchable resource adds `updated_at`, and the scaffold gets a `--search` flag that does so.

| Concern | Design |
| --- | --- |
| Sync | The service publishes `note.changed` and `note.deleted` in the write transaction. The handler loads the current row. A missing row deletes the document. Otherwise it upserts with external versioning, so an older event cannot overwrite a newer document. Handlers are idempotent and tolerate any order. |
| Full reindex | Build `notes_v<N>` from Postgres in keyset batches. Meanwhile events keep updating the live index. When the build ends, replay rows changed since it started, then move the `notes` alias to the new index in one atomic call. No downtime. |
| Query API | `search.query("notes", text, filters, page)` returns ids and highlights. The route loads rows from Postgres through the repository, so ownership checks still run. Every query filters on `owner_id`. |
| Consistency | Eventual. Lag is the poll interval plus handler time, normally seconds. The UI shows the user's own writes from Postgres, not from search. |
| Tests | `FakeSearch` (in memory) for unit tests. The same contract tests run on the real backend. |

Backends:

| Option | Tradeoff |
| --- | --- |
| Postgres full text search and `pg_trgm` | No new component. A generated `tsvector` column with a GIN index is consistent with the row, so no sync and no lag. Ranking, prefix, and trigram fuzzy matching work. Weaker relevance tuning, no BM25, slower facets, and queries load the primary. `pg_trgm` is an extension, so it goes through the extension slot. |
| OpenSearch (Apache 2.0) | Relevance tuning, analyzers, typo tolerance, facets, and scale beyond one primary. A JVM service. Plan 2 GB or more of memory, an estimate not measured. It needs `vm.max_map_count` of at least 262144 on the host. Single node is fine for dev. On one k3s VM it competes with Postgres, so use managed OpenSearch or a separate node in production. |
| Elasticsearch | The same capabilities. The default distribution uses the Elastic License 2.0, and the source is also under SSPL and, since 2024, AGPLv3. Prefer OpenSearch on license grounds. |
| Debezium for sync | Replaces the per-write events with CDC. Needs Kafka Connect. Revisit with Kafka. |

Recommendation: ship `SearchIndex` with two backends. The default answer to the copier question is `postgres`, because it may be enough and costs nothing to run. Move a resource to OpenSearch when you need facets, typo tolerance, or relevance tuning beyond what `ts_rank` gives, or when search queries load the primary. The interface lets one resource move at a time.

Verify: `./verify search` runs the contract tests on `FakeSearch` and on `PostgresSearch` against compose on every PR. A write then a query finds the row. A delete removes it. Reordered events leave the newest version. A reindex during writes loses nothing. `--real` repeats them on OpenSearch nightly.

PR: 22 (v1.1).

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

	Copier asks for `project_name`, `project_slug`, `bundle_id`, `domain`, and the feature questions in [Feature selection](#feature-selection). It writes `.copier-answers.yml`, which `copier update` needs later. The repo is private, so this step needs git access to it.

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

### Feature selection

A new app chooses features when copier asks its questions. Each answer decides which code, chart objects, compose services, `./verify` layers, and CI jobs exist.

```yaml
# copier.yml (excerpt)
async:
  type: str
  help: Background work
  choices: [none, outbox, outbox+workflows]
  default: outbox
web: { type: bool, default: true }
search: { type: str, choices: [none, postgres, opensearch], default: none }   # v1.1
cache: { type: str, choices: [none, in-process, valkey], default: in-process }
flags: { type: str, choices: [none, flagd], default: flagd }
observability: { type: str, choices: [none, otlp, lgtm], default: otlp }
llm: { type: str, choices: [none, llama.rn], default: llama.rn }
```

| Question | Answer | Adds |
| --- | --- | --- |
| `async` | `none` | Nothing. No outbox tables, no worker, no `publish()`. Scheduled jobs are unavailable. |
| | `outbox` | `framework_core.async_`, `app/worker.py`, outbox tables, scheduler. Chart `worker` Deployment. Compose `worker`. `./verify async`. CI `async` job. |
| | `outbox+workflows` | The above plus `app/workflows/`, `app/workflow_worker.py`, the Temporal objects listed in [Durable workflows](#durable-workflows), workflow tests, and the e2e smoke. |
| `web` | `false` | Removes `frontend/`, the Playwright suite, and the Dockerfile's web build stage. `./verify web` is off and `design` skips axe. |
| `search` | `postgres` or `opensearch` | `search.py` files, the chosen backend, `./verify search`. `opensearch` adds the OpenSearch chart objects and a compose service. |
| `cache` | `in-process` or `valkey` | `valkey` adds the Valkey Deployment and compose service. `none` makes `cache.get_or_load` call the loader directly. |
| `flags` | `none` | `/api/v1/meta` returns empty flags. No flagd, no ConfigMap. |
| `observability` | `otlp` or `lgtm` | A collector exporting to `OTEL_EXPORTER_OTLP_ENDPOINT`. `lgtm` adds `otel-lgtm` in compose. `none` removes the collector. |
| `llm` | `none` | Removes `mobile/src/llm`, `./verify llm`, `llm-eval`, and the evals folder. |

Always on, the core:

- The backend with auth, users, Postgres, Alembic, `prestart`, and the generated clients.
- The Expo shell and the design tokens.
- `/api/v1/meta`, OpenTelemetry instrumentation, and JSON logs. With `observability: none` the exporter is off. The code stays.
- The `./verify` runner and the layers `backend`, `migrations`, `api`, `design`, `mobile`, `e2e`, `scaffold`, and `deploy`.
- The Helm chart core, compose, base CI, and Terraform.

Copier writes the answers into `framework.yml`:

```yaml
features: { async: outbox, web: true, search: none, cache: in-process, flags: flagd, observability: otlp, llm: llama.rn }
```

`./verify all` runs only enabled layers. A disabled layer prints `verify search  SKIP  feature off` and does not change the exit code. CI jobs for disabled layers are not rendered.

Opt in later:

1. Run `copier update --data async=outbox+workflows`, or edit `.copier-answers.yml` and run `copier update`.
2. Copier renders the old answers at the old template version and the new answers at the new one, then merges the difference. New files, chart values, compose services, and `framework.yml` changes appear. Files you edited conflict, and you resolve them.
3. A `_tasks` hook runs `scripts/enable-feature <name>`. For `outbox` it runs `alembic revision --autogenerate -m "enable outbox"`, because the framework tables are now imported. You review that migration as usual. Workflows need no app-database migration, since the chart creates the Temporal databases.
4. Run `./verify all`. The new layer now runs.

Opt out later: change the answer to the smaller option and run `copier update`. Copier removes generated files you did not edit. Code that still imports a removed module fails `./verify backend`. Data is not dropped. `scripts/disable-feature <name>` writes a `# phase: contract` migration that drops the tables, and you run it only after you confirm the data is not needed. The Temporal databases stay until you drop them.

Verify: `./verify scaffold` generates an app with every optional feature off, then turns each one on and off in turn, and runs `./verify all` after each change. Copier's answer-change behavior is the part to prove, so that test lands in PR 18.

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
| `Deployment` `api` | `backend` compose service | Backend image. Reads all config from env. New `/healthz` and `/readyz` probes (see below). |
| `Deployment` `worker` | `worker` compose service | Same backend image, command `python -m app.worker`. No Service. One more Deployment per extra queue. |
| `Job` prestart | `prestart` compose service | Command `bash scripts/prestart.sh`. Runs as a Helm `pre-install,pre-upgrade` hook. Helm waits for hooks, so migrations finish before new backend pods roll out. Expand and contract migrations depend on this order. |
| CloudNativePG `Cluster` `postgres` | `db` compose service (`postgres:18`, or `POSTGRES_IMAGE`) | In-cluster only. One primary instance on day one, on a `local-path` volume. Set `postgres.enabled: false` for managed Postgres. The operator lives in `cnpg-system`. See Postgres path. |
| `Ingress` | Traefik `proxy` compose service | k3s bundles Traefik. cert-manager issues Let's Encrypt certificates. |
| `Service` `api` | compose service DNS | Cluster DNS name `api`. CloudNativePG creates `postgres-rw`, which points at the primary. The worker has no Service. It receives no requests and polls Postgres. |
| `Secret` | compose env from `.env` | `DATABASE_URL`, `SECRET_KEY`, object storage keys. |
| `Deployment` otel-collector | New compose service | See [Platform services](#platform-services). |
| `Deployment` and `Service` flagd, `ConfigMap` flags | New compose service | The deploy passes `deploy/flags/flags.json` with `--set-file`, because Helm reads files only inside the chart. flagd mounts the ConfigMap. |
| Temporal server, UI, `temporal-schema` Job, `workflow-worker` | New compose services | Only with workflows. See [Durable workflows](#durable-workflows). |
| OpenSearch | New | v1.1, only with `search: opensearch`. |
| Valkey | New, optional | Off until the backend runs more than one replica. No persistence. |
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

Graceful shutdown: on `SIGTERM`, the pod fails `/readyz`, finishes in-flight requests, then exits. The worker finishes its current batch and stops claiming rows. The workflow worker stops polling and lets running activities finish. Kubernetes defaults give 30 seconds (`terminationGracePeriodSeconds`). Set `preStop` and `--timeout-graceful-shutdown` so the drain fits in that window.

### Postgres path

| Stage | Where Postgres runs | Backups |
| --- | --- | --- |
| Day one | In the cluster, CloudNativePG `Cluster` with one primary instance, on a `local-path` volume | See options below |
| Later | Managed Postgres from the cloud provider | Provider backups and point-in-time recovery |
| Switch | Set `postgres.enabled: false` and put the managed `DATABASE_URL` in the Secret. No app change. | |

Backup options for in-cluster Postgres:

| Option | What it gives | Cost |
| --- | --- | --- |
| `pg_dump` CronJob to object storage | Daily logical dumps. Restore is a full `pg_restore`. | Simple. Loses data since the last dump. No point-in-time recovery. |
| CloudNativePG operator | Continuous WAL archiving to object storage, point-in-time recovery, replicas, failover | One operator to install and learn. |

Recommendation: CloudNativePG for in-cluster Postgres, because the day-one database sits on one disk and needs point-in-time recovery. If the app plans to move to managed Postgres within weeks, the `pg_dump` CronJob is enough for that period.

### Postgres extensions

The slot ships in v1. The first extension, pgvector, ships in v1.1, then PostGIS. The backend LLM path is out of scope, so open question 29 asks who generates embeddings.

| Piece | Design |
| --- | --- |
| One image everywhere | `POSTGRES_IMAGE` feeds the compose `db` service and CI. The chart sets the same image as CloudNativePG `spec.imageName` through `postgres.image`. We build it from `ghcr.io/cloudnative-pg/postgresql:18` plus the extension packages, push it to GHCR, and pin it by digest. |
| Creating extensions | Never in Alembic. `app_migrator` is not a superuser, so `CREATE EXTENSION` there fails. k3s: a CloudNativePG `Database` resource with `spec.extensions`, which also works on a running cluster. `postInitApplicationSQL` runs only at first bootstrap. Compose and CI: `docker-entrypoint-initdb.d/00-extensions.sql`. |
| Migrations | Alembic only uses what exists: a `Vector` column, or `CREATE INDEX ... USING hnsw`. |
| Test databases | `app_test_template` creates every declared extension as a superuser, then migrates. Each pytest worker clones it, so every clone has them. |
| Declaration | `backend/extensions.txt` lists names. It feeds the image build, the init SQL, the `Database` resource, and the template database. |
| Lint | `./verify migrations` fails on any `CREATE EXTENSION` in a migration. It also migrates a database that has only the declared extensions, so an undeclared use fails with "type does not exist". |
| Managed Postgres later | Check the provider's extension allowlist and versions before the move. |

Alternative: CloudNativePG ImageVolume extensions, with a stock Postgres image plus small extension images. It needs Postgres 18, containerd 2.1 or later, and Kubernetes 1.35 (feature gate on 1.33 and 1.34). Compose cannot mount image volumes, so compose and k3s would run different artifacts. Recommendation: one custom image now. Revisit when the k3s release defaults to ImageVolume.

### Service discovery

| Caller | How it finds the API |
| --- | --- |
| Mobile | At build time. `EXPO_PUBLIC_API_URL` is set per EAS build profile. One stable hostname per environment, behind DNS and TLS. No runtime discovery. |
| Web | At build time. Vite reads `VITE_API_URL`. |
| API and workers inside the cluster | Kubernetes Service DNS: `api`, `postgres-rw`, `flagd`, and `temporal-frontend`. The workers poll and have no Service. No extra discovery layer. |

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

Separately from nodes, the outbox as a queue should hold up to hundreds of events per second. Beyond that, polling and table growth push toward a broker, as in [Later transports](#later-transports). Workflows run on Temporal, which has its own limits. `./verify async` can add a throughput check later.

## PR stack

Each PR includes its `./verify` output as proof. The stack lands together through rebase-merge.

| # | PR | Proof in PR |
| --- | --- | --- |
| 1 | Trim template: drop deploy and upstream-only CI, keep web, add `.env.example` | Existing backend and Playwright tests pass |
| 2 | `./verify` entry point that reads `framework.yml`, `prestart` service, test isolation (rollback per test, database per xdist worker), `backend` and `api` layers | `./verify backend`, `./verify api` |
| 3 | `./verify migrations`: timeouts, squawk, `oasdiff`, contract-marker lint, extension lint, `app_migrator` and `app_runtime` roles | `./verify migrations` |
| 4 | Backend code layout: move `User` and `Item` to `app/resources/`, `OwnedRepository`, ruff `S608` | `./verify backend api migrations` |
| 5 | Outbox, worker service, handler settings (`queue`, `timeout`, `concurrency`), retention job, `./verify async` | `./verify async` |
| 6 | Jobs without a domain write, `@schedule` scheduler with `dedupe_key` | `./verify async` with a fake clock |
| 7 | OpenTelemetry: instrumentation, JSON logs, `traceparent` on outbox rows, collector and `otel-lgtm` in compose | `./verify async` with the trace assertion |
| 8 | Feature flags: OpenFeature, flagd, `/api/v1/meta` | `./verify backend api` |
| 9 | Cache: interface, in-process coalescing, optional Valkey backend | `./verify backend` |
| 10 | Workflows: Temporal wiring, `start_workflow`, `app/workflows/`, workflow worker, compose `temporal` | `./verify async` with workflow tests |
| 11 | Expo shell, generated client into `mobile/`, login, `/api/v1/meta` fetch | App logs in on simulator (screenshot), client diff check |
| 12 | `@framework/tokens`, `tokens.css` for web, mobile base components, `./verify design` | `./verify design`, `./verify web` |
| 13 | `LLM` interface, `FakeLLM`, `./verify llm` | `./verify llm` |
| 14 | llama.rn runtime, `LlamaCppHostLLM`, smoke test, `llm-eval` with `todo-extract` and `injection` | `./verify llm --real`, eval report |
| 15 | Maestro flows, `./verify mobile` and `./verify e2e`, including the Temporal smoke | `./verify mobile`, `./verify e2e` |
| 16 | `./scripts/new-resource` with relationships, `Notebook`, `Note`, and `Tag` generated by it, query-count fixture, `./verify scaffold` | `./verify backend migrations api mobile e2e scaffold` |
| 17 | CI workflows | Green Actions run on the PR |
| 18 | Packages, copier template with feature questions, `enable-feature` and `disable-feature`, `init-env`, new-app flow, upgrade path, contract snapshots | `copier copy`, then an answer-change round trip, then `./verify all` |
| 19 | Helm chart with collector, flagd, optional Valkey, Temporal objects, and `postgres.image`. `/healthz`, `/readyz`, graceful shutdown, pool budget check, `./verify deploy` in CI. | `./verify deploy`, including the rolling-upgrade check |
| 20 | Terraform and cloud-init for one k3s VM, backups, manual `helm upgrade` deploy | First manual deploy to the VM, `/healthz` over TLS |
| 21 | v1.1: extension image, `Database` extensions, pgvector | `./verify migrations backend deploy` |
| 22 | v1.1: `SearchIndex`, Postgres backend, OpenSearch backend, `./verify search` | `./verify search`, `./verify search --real` |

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
18. **Move `User` and `Item` into `app/resources/`?** Recommended, so there is one pattern. Upstream changes to those files then need manual merges.
19. **API nesting.** ID-only in lists and writes, nested in detail (recommended), or one shape everywhere?
20. **Row-level security.** Off by default with opt-in per table (recommended), or on for every owned table?
21. **Telemetry backend.** SaaS free tier (recommended), self-hosted Grafana LGTM, or SigNoz? Keep Sentry for errors?
22. **Feature flags.** flagd with flags in git (recommended), Unleash or GrowthBook for a UI, or a Postgres table? Consul is not recommended.
23. **Cache backend.** In-process first and Valkey at more than one replica (recommended), or Valkey from day one?
24. **Dual writes for table reshapes.** Trigger (recommended) or application code?
25. **Workflow engine.** Temporal (recommended) or Conductor OSS? Workflows stay opt-in: `async` defaults to `outbox`.
26. **Temporal storage.** Two databases in the existing CloudNativePG cluster (recommended for day one), or its own cluster from the start?
27. **Scheduler.** In-worker `@schedule` (recommended) or Kubernetes `CronJob`?
28. **Temporal packaging.** Our minimal templates (recommended) or the upstream chart as a subchart? Also: Temporal UI by `port-forward` only (recommended), or on the ingress behind auth?
29. **Extensions.** One custom Postgres image everywhere (recommended) or CloudNativePG ImageVolume extensions? Who generates pgvector embeddings, given that the backend LLM path is a non-goal?
30. **Search.** Postgres full text search first (recommended), or OpenSearch from the start? If OpenSearch, managed or in the cluster? Is v1.1 the right date?
31. **Feature defaults.** Are the copier defaults right: `async: outbox`, `search: none`, `cache: in-process`, `flags: flagd`, `observability: otlp`, `llm: llama.rn`? May `async: none` stay a choice, given it removes scheduled jobs?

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
| Rewriting test isolation breaks template tests | Port the module-scoped token fixtures in PR 2. Keep the 90% coverage gate from `test-backend.yml`. |
| Code layout diverges from upstream | Upstream changes to `User` and `Item` need manual merges. Open question 18. |
| Valkey adds a stateful component | Optional, no persistence, and the app falls through to the loader when it is down |
| Prompt injection cannot be prevented | Output treated as data, action allowlist with confirmation, server-side validation, injection evals |
| Telemetry cost and label cardinality | Sampling in the collector. No user ids as metric labels. |
| Temporal determinism and workflow versioning mistakes | Replay tests on recorded histories in CI. Keep logic in activities, and keep workflows short. |
| Temporal history shards are fixed at first start | Set 512, as the small-deployment guide says, in chart values with a comment. Changing it later means a new Temporal service. |
| Temporal load on the shared Postgres | Separate databases and roles, Temporal in the connection budget, and a move to its own cluster when volume grows. |
| The time-skipping test server is a legacy build | Pin it. Real-server smoke test in `./verify e2e` and `./verify deploy`. |
| Scheduler double fire or missed run | `dedupe_key` makes a double fire one row. After downtime only the latest missed run is enqueued. |
| Search index drifts from Postgres | Versioned upserts, full reindex with alias swap, and contract tests. Eventual lag is stated, not hidden. |
| Extension image drift or a failed upgrade | One image, pinned by digest, built in CI. Undeclared extensions fail `./verify migrations`. |
| Toggling a feature conflicts with edited files | The round-trip test in `./verify scaffold`. Conflicts are resolved by a person, as with any `copier update`. |
| Upstream template moves on | Backend stays close to upstream. Pull upstream fixes per release. |
