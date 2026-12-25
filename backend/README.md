# FastAPI Project - Backend

## Requirements

* [Docker](https://www.docker.com/).
* [uv](https://docs.astral.sh/uv/) for Python package and environment management.

## Local Development

Run the backend locally and connect it to PostgreSQL in Docker Compose.

From the project root, start PostgreSQL and Mailpit:

```console
$ docker compose up -d db mailpit
```

Then, from `./backend/`, install the dependencies, prepare the database, and start the development server:

```console
$ uv sync
$ uv run bash scripts/prestart.sh
$ uv run fastapi dev
```

The API is available at `http://localhost:8000`, with automatic interactive docs at `http://localhost:8000/docs`.

## General Workflow

Run backend commands from `./backend/` with `uv run`. Make sure your editor uses the Python interpreter at `.venv/bin/python` in the project root.

Modify or add SQLModel models for data and SQL tables in `./backend/app/models.py`, API endpoints in `./backend/app/api/`, CRUD (Create, Read, Update, Delete) utils in `./backend/app/crud.py`.

## VS Code

There are already configurations in place to run the backend through the VS Code debugger, so that you can use breakpoints, pause and explore variables, etc.

The setup is also already configured so you can run the tests through the VS Code Python tests tab.

## Full Stack with Docker Compose

To run the backend and built frontend in Docker Compose:

```console
$ docker compose watch
```

The `prestart` service migrates the database and creates the first superuser. `backend` waits for it to finish.

The application is available at `http://localhost:8000`.

### Docker Compose Override

The `compose.override.yml` file contains local settings for published ports, source synchronization, automatic image rebuilds, and backend reloads. Docker Compose applies it automatically when you run `docker compose` without an explicit file list.

To open a shell in the backend container:

```console
$ docker compose exec backend bash
```

## Backend Tests

From the repository root, run:

```console
$ ./verify backend
```

It starts its own Postgres in Docker, runs `ruff check`, then runs Pytest in the backend image across xdist workers, with a 90% coverage gate. It does not touch your dev database. Pass extra Pytest arguments after `--`, for example `./verify backend -- -x`.

Each test runs inside a transaction that rolls back. Each xdist worker gets its own database, cloned from a template that is migrated once per run. Mark a test `@pytest.mark.commits` when it needs real commits, for example to test locking. It then runs outside the rollback, and the worker database is truncated after it. The fixtures are in `tests/conftest.py`.

Modify existing tests or add new ones in `./backend/tests/`.

## Migrations

Make sure you create a revision of your models and upgrade the database with that revision every time you change them. From the `backend` directory, use `uv` to run Alembic against the PostgreSQL container:

* Alembic is already configured to import your SQLModel models from `./backend/app/models.py`.

* After changing a model (for example, adding a column), create a revision:

```console
$ uv run alembic revision --autogenerate -m "Add column last_name to User model"
```

* Commit to the git repository the files generated in the alembic directory.

* After creating the revision, run the migration in the database (this is what will actually change the database):

```console
$ uv run alembic upgrade head
```

If you don't want to use migrations at all, uncomment the lines in the file at `./backend/app/core/db.py` that end in:

```python
SQLModel.metadata.create_all(engine)
```

and comment the line in the file `scripts/prestart.sh` that contains:

```console
$ alembic upgrade head
```

If you don't want to start with the default models and want to remove them / modify them, from the beginning, without having any previous revision, you can remove the revision files (`.py` Python files) under `./backend/app/alembic/versions/`. And then create a first migration as described above.

## Observability

The backend and the worker write one JSON object per line to stdout, with `trace_id`, `span_id`, and `request_id`. Exception messages are left out, because they can carry row values. The exception type and stack stay. Exported spans keep the exception type and drop its message and stack.

Each response has an `X-Request-ID` header. The backend reuses the one you send if it is at most 128 characters of letters, digits, `.`, `_`, or `-`.

A trace covers the request, the outbox insert, and the handler: `publish()` stores the `traceparent` on the row. Creating an item publishes `item.created` as the example.

The backend records request count, errors, and duration per route (`http.server.duration`) and pool connections in use. The worker records `outbox.lag`, `outbox.dead_letters`, and `outbox.handler.duration`. Every worker replica reports the same lag and dead-letter values, so aggregate them with max.

Traces and metrics are recorded always and leave the process only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. The design is in [Appendix H](../docs/rfcs/0001/h-platform-services.md#logs-metrics-and-traces-with-opentelemetry).

## Feature Flags

Declare each flag in `backend/app/flags/registry.py` and `ops/deploy/flags/flags.json`, then read it with `evaluate(flag, context)`. A flag is private unless you set `public=True`. Only the API process connects a flag provider, so code in the outbox worker gets defaults.

In a test, set values with the `flags` fixture:

```python
def test_banner(flags: SetFlags) -> None:
    flags({"welcome_banner": "Hi"})
```

## Workflows

Define workflows and activities with `temporalio` in `backend/app/workflows/`, and add them to `registry.py`. `onboarding.py` is the example.

Start one with `start_workflow`. From an outbox handler, build the workflow id from the event id:

```python
start_workflow("OnboardUser", {"user_id": user_id}, workflow_id=f"onboard-{event.id}")
```

A second start with the same id returns `started=False` and runs nothing, for as long as the Temporal server keeps the first run. Activities run at least once, so give each side effect an idempotency key. The call raises `TemporalDisabled` unless `TEMPORAL_ENABLED` is true.

A change that reorders, adds, or removes workflow steps breaks runs that are in progress. Guard it with [`workflow.patched`](https://docs.temporal.io/develop/python/versioning). The replay test fails on such a change. To record a history for a new version, run this in `backend/`, then commit the file:

```console
$ uv run python -m tests.workflows.record_history ../ops/verify/workflow-histories/onboard-user-v2.json
```

## Cache

Read through the cache with `get_cache().get_or_load(key, loader, ttl)`, and call `delete(key)` after you commit a write. Build keys with `cache_key(resource, id, schema_version)`.

Values are stored as JSON, so a hit returns a new copy and a tuple comes back as a list. For a Pydantic model or a dataclass, pass `codec=TypeAdapter(Model)`.

One loader runs per key in each process. The default in-process cache holds `CACHE_MAX_ENTRIES` entries. A `delete` in one process does not clear the entries of another, so the TTL bounds staleness.

Use Valkey when you run more than one backend replica. Set `CACHE_BACKEND=valkey` and, outside compose, `VALKEY_URL`. In compose, also start the service with `docker compose --profile valkey up`. Pods then share entries, a lock coalesces misses across pods, and `delete` reaches all of them. When Valkey is down, reads call the loader and `cache.errors` counts each failure. A `delete` during an outage is lost, so the TTL bounds staleness then too. Cache an endpoint only after traces show that it is hot. The design is in [Appendix H](../docs/rfcs/0001/h-platform-services.md#caching-with-request-coalescing).

## Object Storage

Store files with `get_storage()`: `put`, `get`, `delete`, `list`, `presign_upload`, and `presign_download`. `list` matches whole path segments, so `u/1` does not match `u/10`. Build keys on the server. The storage layer rejects `..` and empty segments, but it does not check who owns a key.

A signed upload URL does not limit the content type or the size, whatever you pass as `content_type` or `max_bytes`. Check both after the upload, before you use the object.

In a test, take the `storage` fixture to get the `MemoryStorage` that `get_storage()` returns. Its signed URLs are fake.

`STORAGE_BACKEND=s3` uses `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT_URL`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. Leave the keys unset to use the credentials of the environment. Signed URLs use `S3_PUBLIC_ENDPOINT_URL`, so set it to an address that your clients can reach.

## Email Templates

The email templates are written with [React Email](https://react.email) in `./packages/react-email/`. The `emails` directory holds one component per email and the `ui` directory holds the shared components (layout, heading, button, link, callout).

The rendered HTML in `./backend/app/email-templates/` is generated from those components. It is what the application sends and should not be edited by hand.

To preview the emails while editing them, start the dev server from the root of the project:

```console
$ bun run email:dev
```

Values coming from the backend are declared as Jinja placeholders in the component props, for example `username = "{{ username }}"`. The context for each email is built in `generate_*_email()` in `./backend/app/utils.py`, so a new placeholder needs to be added there too.

Once you are done, regenerate the templates used by the application:

```console
$ bun run email:export
```
