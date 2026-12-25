# Appendix B: Async and workflows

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
def index_item(event: Event, session: Session) -> None: ...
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

Decision: the in-worker scheduler. Both options call the same `publish()`.

```python
@schedule("0 3 * * *")  # above @handler; five fields, UTC
@handler("sessions.purge")
def purge_sessions(event: Event, session: Session) -> None: ...
```

- The job name is the event type. The payload is `{"scheduled_for": "<ISO 8601 time>"}`, and the key is `<job>:YYYY-MM-DDTHH:MMZ`.
- On taking the lock, the scheduler publishes the latest past run unless it already exists. A new schedule therefore runs once when it is first deployed.
- It looks back just under 7 days, the retention of done rows. An older missed run is skipped, because its key may be free again.
- A dead-lettered run is not published again.
- The lock is held by a database session, so the worker must not connect through a transaction-mode pooler.
- `publish()` returns `None` when the `dedupe_key` already exists.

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

Decision: Temporal.

- Workflows are Python in the same repo and tests, with types, a time-skipping test environment, and replay checks.
- It fits a single VM in the small-deployment shape, and its state lives in the Postgres we already back up with point-in-time recovery.
- It carries trace context through the OpenTelemetry interceptor.
- Cost: determinism rules, workflow versioning, and a larger learning curve than Conductor. Pick Conductor instead if non-engineers must edit flows as JSON or in a UI, or if the team will not take on determinism rules.

Interface boundary. The framework exposes only how to start and observe workflows. Definitions use `temporalio` directly, in `app/workflows/`.

```python
from framework_core.workflows import start_workflow


@handler("signup.completed")
def start_onboarding(event: Event, session: Session) -> None:
    start_workflow(
        "OnboardUser",
        {"user_id": event.payload["user_id"]},
        workflow_id=f"onboard-{event.id}",
    )
```

`start_workflow` uses the event id as the workflow id with `id_reuse_policy=REJECT_DUPLICATE`, and treats "already started" as success. Redelivery of the outbox event then starts one workflow. Activities are at least once, like handlers, and need idempotency keys. A move to Conductor rewrites `app/workflows/`. Call sites do not change.

Deployment, when `async` includes workflows:

| Object | Notes |
| --- | --- |
| `Deployment` `temporal` and `Service` `temporal-frontend` (port 7233) | The `temporalio/server` image, all services in one process. `NUM_HISTORY_SHARDS=512`, set before first start. |
| `Deployment` `temporal-ui` and `Service` | ClusterIP only. Reach it with `kubectl port-forward` until it sits behind auth. |
| `Job` `temporal-schema` | Argo CD `Sync` hook in wave 0, before the Temporal pods in wave 1. Runs `temporal-sql-tool` from `temporalio/admin-tools`. |
| CloudNativePG `Database` `temporal` and `temporal_visibility`, role `temporal` | Same cluster as the app database. The `app_runtime` role has no access. |
| `Deployment` `workflow-worker` | Backend image, command `python -m app.workflow_worker`. No Service. |
| Compose | A `temporal` service running `temporal server start-dev` (SQLite, development only), and the same `workflow-worker`. |

Packaging: our own minimal templates for the single-process server, not the upstream chart. Revisit when the server splits into services.

Verify: `./verify async` runs workflow tests on `start_time_skipping()` (one workflow per event id on redelivery, timers, activity retries, replay of recorded histories in `ops/verify/workflow-histories/`) and asserts the trace includes the activity. `./verify e2e` runs one smoke test on the compose `temporal` service. `./verify deploy` runs the real Postgres-backed server in k3d.

PR: 10, after OpenTelemetry. Workflows are opt-in at creation (see [Feature selection](f-upgrades-and-feature-selection.md#feature-selection)).

### Later transports

Call sites see only `publish()` and `@handler`. The outbox poller can later be replaced without changing them.

Kafka is not in v1. It earns its place when many independent consumers each need their own replay position, when throughput exceeds what Postgres polling sustains, or when events stream to analytics. The upgrade path keeps `publish()` and handlers unchanged: Debezium tails the `outbox` table through Postgres logical replication into Kafka or Redpanda. This is future work.
