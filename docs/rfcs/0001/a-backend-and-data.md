# Appendix A: Backend and data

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
├── ops/                     # ops data, so the root files ./verify and ./deploy can exist
│   ├── verify/
│   │   ├── api/             # app-owned API checks, one file per resource
│   │   └── contracts/       # openapi.json and client snapshots per mobile release
│   └── deploy/
│       ├── chart/           # Helm chart: api Rollout, worker, prestart Job, Postgres, flagd, Temporal, ingress
│       ├── values/          # ci.yaml, preprod.yaml, prod.yaml. Digest bumps edit only these.
│       ├── drivers/         # the chosen driver's files, one driver per repo
│       └── flags/           # flags.json for flagd
├── verify                   # entry point script
├── deploy                   # entry point script for rollout, see appendix G
├── framework.yml            # enabled features, written by copier, read by ./verify
├── RULES.md                 # judgment-only repo rules, see appendix D, auto-merge readiness
├── .gitattributes           # linguist-generated=true on pure generated files, see appendix D, PR hygiene
├── backend/extensions.txt   # declared Postgres extensions
├── infra/
│   └── terraform/           # modules/aws, contract/, envs/. cloud-init installs k3s.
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
| Deployed (k3s) | In-cluster CloudNativePG `Cluster` with one primary instance, later managed Postgres through `DATABASE_URL` | The `prestart` Job (an Argo CD `Sync` hook) runs `scripts/prestart.sh` and must finish before new backend pods roll. Expand and contract migrations depend on that order. |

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
| k3d cluster | Worktree | Name `maf-deploy-<worktree hash>`. A run deletes a stale cluster of that name first. |
| Simulators | Developer | Maestro drives the local simulator |
| GHCR images | Shared | Immutable SHA tags, never overwritten |
| Pre-prod cluster | Shared | One per project. See [Rollout](g-deployment-and-scaling.md#rollout). |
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

## Data model workflows

### Backend code layout

Today `backend/app/crud.py` holds the user functions and `create_item`. `backend/app/models.py` holds the `User` and `Item` tables, every API schema, and `Token` and `Message`. `routes/items.py` runs its own queries. Both shared files grow with every resource, and every resource PR touches them.

| Option | Shape | Tradeoff |
| --- | --- | --- |
| A. Split by layer | `app/models/<name>.py`, `app/crud/<name>.py`, `app/api/routes/<name>.py` | Smallest change from upstream. One resource spreads over three folders. |
| B. Folder per resource | `app/resources/<name>/` with `models.py`, `schemas.py`, `repo.py`, `service.py`, `routes.py`, `events.py` | One folder per resource. The scaffold writes one folder, and deleting a resource deletes it. Larger diff from upstream for `User` and `Item`. |
| C. Generic repository | `Repository[ModelT, CreateT, UpdateT]` in `framework-core`, one subclass per resource | Removes the repeated get, list, create, update, and delete code. Complex queries are still hand-written, and the generics hide some SQL. |

Decision: B, with a small C base for the standard operations.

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
| `ops/verify/api/notes.ts` | CRUD and permission checks through the generated client |

Model, following `Item`, plus an index on the foreign key that `Item.owner_id` lacks:

```python
class NoteBase(SQLModel):
    title: str = Field(min_length=1, max_length=255)
    body: str = Field(default="", max_length=10_000)


class Note(NoteBase, table=True):
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    created_at: datetime | None = Field(default_factory=get_datetime_utc)
    owner_id: uuid.UUID = Field(
        foreign_key="user.id", nullable=False, ondelete="CASCADE", index=True
    )
    owner: User | None = Relationship(back_populates="notes")
```

`schemas.py` holds `NoteCreate`, `NoteUpdate` (all fields optional), `NotePublic`, and `NotesPublic`, shaped like the `Item` schemas.

Service and route:

```python
# service.py
def create_note(session: Session, user: User, note_in: NoteCreate) -> Note:
    note = note_repo.create(session, note_in, owner_id=user.id)
    publish(
        session, Event(type="note.created", payload={"note_id": str(note.id)})
    )  # optional
    session.commit()
    session.refresh(note)
    return note


# routes.py
@router.post("/", response_model=NotePublic)
def create_note(
    *, session: SessionDep, current_user: CurrentUser, note_in: NoteCreate
) -> Any:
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

Decision: ID-only in lists and writes, nested in `GET /<resource>/{id}`. Never nest one-to-many collections. Page them at their own endpoint, such as `GET /notebooks/{id}/notes`.

Ownership across foreign keys: when a request sets `notebook_id` or `tag_ids`, the service loads each one with `get_owned`. Without that check, a user can attach a note to another user's notebook by guessing its id.

#### Worked example: `Notebook`, `Note`, and `Tag`

A notebook has many notes. A note has many tags, and a tag has many notes.

```python
class NoteTag(SQLModel, table=True):
    note_id: uuid.UUID = Field(
        foreign_key="note.id", ondelete="CASCADE", primary_key=True
    )
    tag_id: uuid.UUID = Field(
        foreign_key="tag.id", ondelete="CASCADE", primary_key=True, index=True
    )


class Note(NoteBase, table=True):
    # id, created_at, owner_id, owner as above
    notebook_id: uuid.UUID = Field(
        foreign_key="notebook.id", ondelete="CASCADE", index=True
    )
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
- `./verify api` runs `oasdiff breaking` between `ops/verify/contracts/openapi-<last mobile release>.json` and the current `openapi.json`. A breaking change fails the PR.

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

A migration that hits `lock_timeout` fails the prestart Job. Argo stops the sync, the old pods keep serving, and you rerun later.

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

Decision: a trigger, unless the transform needs application logic.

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

Old-client contract test: each mobile release copies `openapi.json` and `mobile/src/client/` into `ops/verify/contracts/mobile-<version>/`. `./verify api` runs the API checks with the current client, then with every snapshot at or above the minimum supported version, against the new backend.
