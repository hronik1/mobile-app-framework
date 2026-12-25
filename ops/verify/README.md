# ./verify

`./verify` runs one verification layer per argument and prints one summary line per layer. Paste those lines into a PR as proof. The design, the full layer list, and the exit codes are in [RFC 0001 appendix D](../../docs/rfcs/0001/d-verification-and-ci.md).

```console
$ ./verify doctor
$ ./verify backend migrations api
$ ./verify backend -- -x -k login
$ ./verify design web
```

Arguments after `--` go to the layer. `backend` passes them to Pytest and `web` passes them to Playwright. `./verify` rejects `--junitxml` and `--junit-xml` there, because it sets the JUnit output path itself.

## Layers built so far

| Layer | What runs | Needs |
| --- | --- | --- |
| `doctor` | Checks the pinned `bun` from `.tool-versions`, a reachable Docker daemon, and Docker Compose 2.20 or newer. Reports architecture, memory, disk, KVM, and macOS, then lists which layers this box can run. | Nothing |
| `backend` | Builds the backend image, starts Postgres and Mailpit, then runs `backend/scripts/test.sh` in the image: `ruff check`, then Pytest across xdist workers with the 90% coverage gate. | Docker, 2 GB RAM |
| `migrations` | Starts Postgres, runs the `provision` service, then runs `backend/scripts/migration_db_checks.py` and `backend/scripts/check-migrations.sh` in the backend image: upgrade from empty, `alembic check`, seeded upgrade, downgrade and upgrade, `app_runtime` cannot `CREATE TABLE`, contract-marker and extension lints, squawk, and `oasdiff breaking` against `ops/verify/contracts/openapi.json`. Downloads pinned squawk and oasdiff into `verify-out/tools/` and checks their sha256. | Docker, 1 GB RAM, network for the first tool download |
| `api` | Starts the compose stack, including the `prestart` migration service, then runs `bun test ops/verify/api`. The checks drive the generated client against the live API, including a flag value that flagd serves and the 426 for an old app version. | Docker, 1 GB RAM |
| `async` | Runs `backend/tests/outbox` against Postgres while two `worker` replicas run, and fails if a replica stops or restarts. With observability on, it also starts the backend and an OpenTelemetry Collector, creates an item, and asserts that one trace holds the request span, the outbox insert, and the worker handler span. The export is in `verify-out/async-traces.jsonl`. With `async: outbox+workflows`, it also runs `backend/tests/workflows` on the Temporal time-skipping test server, including a replay of the histories in `ops/verify/workflow-histories/`. The first run downloads that server into `verify-out/tools/temporal/`. It does not use the compose `temporal` service. | Docker, 2 GB RAM |
| `web` | Starts the compose stack with the backend in development mode, then runs the `frontend/` Playwright suite on this host against the built web app and the Mailpit inbox. The accessibility specs are left to `design`. | Docker, 2 GB RAM, network for the first Chromium download |
| `llm` | Installs `mobile/` dependencies, then runs the LLM contract and unit tests plus the assistant UI tests in `mobile/tests/unit`, `tsc --noEmit`, and `biome check` on `mobile/`. `--real` exits 2 until PR 14 adds the `LlamaCppHostLLM` smoke test. | 1 GB RAM |
| `design` | Fails if `frontend/src/tokens.css` or `mobile/src/ui/tokens.native.ts` differs from `packages/tokens`, runs the color and WCAG AA contrast tests, checks `mobile/**/*.tsx` for pressables without a role and label and for disabled font scaling, then runs `@axe-core/playwright` on the web routes in both themes. With `web` off it skips axe. Run `bun run tokens:generate` after a token change. | Docker, 2 GB RAM, network for the first Chromium download |

`bun ops/verify/mobile-web.ts` is not a layer yet. [The mobile README](../../mobile/README.md#tests) describes it.

Every other layer exits 2 with `not built yet (PR <n>)`, where `<n>` is its row in the RFC PR stack. A layer of a feature that `framework.yml` turns off prints `SKIP` and does not change the exit code.

## Isolation

Each run uses its own compose project, `verify-<hash of the worktree path>-<layer>-<random per-run id>`, its own backend image tag, and fresh random secrets in place of every `changethis` value in `.env.example`. It publishes no fixed host ports. It never reads `.env`. A run does not touch your dev stack, a run in another worktree, or a concurrent run in the same worktree. It removes its containers, volumes, and networks when it ends, including when it receives SIGINT or SIGTERM. The overlay is `ops/verify/compose.yml`.

## Output

- `verify-out/<layer>.log` holds the full output of every command a layer ran.
- `verify-out/<layer>-junit.xml` holds the test report that the summary counts come from.
- `--json` also writes `verify-out/<layer>.json`.

## Memory

The memory each layer needs is in `packages/verify/src/layers.ts`. A box with less available memory prints `SKIP`, and `./verify` exits 1 unless you pass `--allow-skip`. To remeasure, sample `docker stats --no-stream` every second during a run and add the peaks of the containers whose names start with `verify-`.

## Add a layer

1. Write the layer as a function that returns an `Outcome`, next to `packages/verify/src/backend.ts`.
2. In `LAYERS` in `packages/verify/src/layers.ts`, change its entry from `planned` to `built`, with its memory need.
3. Run `cd packages/verify && bun test src`.
