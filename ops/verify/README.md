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
| `api` | Starts the compose stack, including the `prestart` migration service, then runs `bun test ops/verify/api` with the current generated client. It reads `min_supported_app_version` from `/api/v1/meta`, and for each `ops/verify/contracts/mobile-<version>/` at or above it, checks the live `/api/v1/openapi.json` for breaking changes against the snapshot's `openapi.json` and reruns the checks with the snapshot's `client/`. The checks include a flag value that flagd serves and the 426 for an old app version. | Docker, 1 GB RAM |
| `async` | Runs `backend/tests/outbox` against Postgres while two `worker` replicas run, and fails if a replica stops or restarts. With observability on, it also starts the backend and an OpenTelemetry Collector, creates an item, and asserts that one trace holds the request span, the outbox insert, and the worker handler span. The export is in `verify-out/async-traces.jsonl`. With `async: outbox+workflows`, it also runs `backend/tests/workflows` on the Temporal time-skipping test server, including a replay of the histories in `ops/verify/workflow-histories/`. The first run downloads that server into `verify-out/tools/temporal/`. It does not use the compose `temporal` service. | Docker, 2 GB RAM |
| `web` | Starts the compose stack with the backend in development mode, then runs the `frontend/` Playwright suite on this host against the built web app and the Mailpit inbox. The accessibility specs are left to `design`. | Docker, 2 GB RAM, network for the first Chromium download |
| `llm` | Installs `mobile/` dependencies, then runs the LLM contract and unit tests plus the assistant UI tests in `mobile/tests/unit`, `tsc --noEmit`, and `biome check` on `mobile/`. With `--real`, it also checks that `llama-server` is installed, downloads the pinned `qwen2.5-0.5b-instruct-q4_k_m` GGUF (or uses `MAF_LLM_MODEL_PATH`) into `MAF_MODEL_CACHE_DIR` or `~/.cache/maf-models` after checking its sha256, and runs the contract tests against `LlamaCppHostLLM`. A missing `llama-server` exits 2. | 1 GB RAM, and for `--real` `llama-server` plus network for the first model download |
| `llm-eval` | Runs `evals/todo-extract` and `evals/injection` through `LlamaCppHostLLM` on `qwen2.5-1.5b-instruct-q4_k_m` at temperature 0 and seed 1. Prints each check's pass rate against its bar in `thresholds.json` and its `baseline.json`, and exits 3 when a check is below its bar or more than 2 points below its baseline. Writes `verify-out/llm-eval/<model>.json` and `.md`. `./verify all` leaves it out. | `llama-server`, 4 GB RAM, network for the first model download |
| `design` | Fails if `frontend/src/tokens.css` or `mobile/src/ui/tokens.native.ts` differs from `packages/tokens`, runs the color and WCAG AA contrast tests, checks `mobile/**/*.tsx` for pressables without a role and label and for disabled font scaling, then runs `@axe-core/playwright` on the web routes in both themes. With `web` off it skips axe. Run `bun run tokens:generate` after a token change. | Docker, 2 GB RAM, network for the first Chromium download |
| `mobile` | Checks every flow in `mobile/.maestro/`: YAML syntax, `appId: com.example.app`, a non-empty command list, and that each `id:` selector is a `testID` in `mobile/app` or `mobile/src`. Then, when `maestro` and a booted iOS Simulator (`xcrun simctl`) or Android emulator (`adb`) are present, also fails when a flow uses a `${...}` variable other than `EMAIL`, `PASSWORD`, or `ITEM_TITLE`. It then starts the compose backend, makes it reachable at the app default `localhost:8000` (`adb reverse` on Android, a local forward on the iOS Simulator), and runs each flow except `upgrade-426` with `maestro test -e EMAIL=... -e PASSWORD=... -e ITEM_TITLE=...` and `EXPO_PUBLIC_LLM=fake` while `MIN_SUPPORTED_APP_VERSION` is `1.0.0`. Then it restarts the backend with `MIN_SUPPORTED_APP_VERSION=99.0.0` and runs `upgrade-426` alone, so the login flows and the 426 flow do not conflict on one server. Otherwise prints `SKIP` with `no booted simulator or maestro CLI (needs macOS or Linux with KVM)`, which is required, so the exit code is 1 unless you pass `--allow-skip`. | 4 GB RAM, and a simulator with the dev build for a run that is not skipped |
| `e2e` | Starts the compose stack with the backend, the outbox `worker`, Mailpit, and the OpenTelemetry Collector. Drives the app with Maestro `login-and-items` when a booted simulator and `maestro` are present, forwarding the device `localhost:8000` to the compose backend and reading the sender trace id from the `last-trace-id` element in `maestro hierarchy`, otherwise builds the Expo Web app and runs `mobile/e2e/items.spec.ts` with Playwright. The flow signs in, creates an item, and uses the assistant with `FakeLLM`. Then asserts that the generated mobile client reads the created item back, that `psql` in the `db` container finds its `item.created` outbox row, and that the `traceparent` trace id the app sent reaches a backend HTTP server span in the collector export. With `async: outbox+workflows` or `--real`, also starts `temporal` and `workflow-worker` and starts `OnboardUser` on that server, and passes when the compose worker completes its first activity. `OnboardUser` then sleeps three days, so the smoke does not wait for the workflow result. | Docker, 4 GB RAM, network for the first Chromium download |
| `scaffold` | Creates a temporary detached `git worktree` at `HEAD`, so uncommitted changes are not included and the caller's tree stays clean. Starts Postgres there, upgrades it to head, runs `./scripts/new-resource` for a throwaway `Snippet` with `--belongs-to Notebook`, `--many-to-many Tag`, `--nest`, and `--event`, autogenerates its migration, and regenerates the OpenAPI clients. Then runs the `backend`, `migrations`, and `api` layers inside that worktree. It also copies the template from a clean detached worktree at `HEAD` with `copier copy` (optional features off, custom branding) into a fresh temp dir, checks the generated answers, `framework.yml`, `.env` secrets, and branding, checks that `scripts/init-env` keeps an existing `.env` and that `--force` rotates every secret, runs the `enable-feature push` / `disable-feature push` round trip, and runs `./verify doctor` and `scripts/test_scaffold_scripts.py` inside the generated app. Removes the worktrees and temp dirs and its compose projects when it ends. | Docker, 2 GB RAM |
| `deploy` | Static: at most one deploy driver in `ops/deploy/drivers/`, matching `framework.yml`; `run` steps in `.github/workflows/deploy*.yml` and `deploy*.yaml` call only `./deploy` and `./verify`, and `uses` steps call only allowlisted checkout, runtime setup, and OIDC actions; auto-discovered tests and type checking for `packages/deploy/`; no `lookup` in the chart, `helm lint` and `helm template` for each environment, digest pins, sync waves, the connection budget, and renders that must fail. Then, without `--static`: creates a k3d cluster and registry, pushes three backend images, installs cert-manager, CloudNativePG, Argo Rollouts, and Argo CD, syncs the chart from the registry, and checks the ingress over TLS. Upgrades through the canary under load, then aborts a broken canary and rolls back. The pinned tools and manifests download into `verify-out/tools/`. | 6 GB RAM, network for downloads. Docker unless `--static`. |

`bun ops/verify/mobile-web.ts` is not a layer yet. [The mobile README](../../mobile/README.md#tests) describes it.

Every other layer exits 2 with `not built yet (PR <n>)`, where `<n>` is its row in the RFC PR stack. A layer of a feature that `framework.yml` turns off prints `SKIP` and does not change the exit code.

## Isolation

Each run uses its own compose project, `verify-<hash of the worktree path>-<layer>-<random per-run id>`, its own backend image tag, and fresh random secrets in place of every `changethis` value in `.env.example`. It publishes no fixed host ports. It never reads `.env`. A run does not touch your dev stack, a run in another worktree, or a concurrent run in the same worktree. It removes its containers, volumes, and networks when it ends, including when it receives SIGINT or SIGTERM. The overlay is `ops/verify/compose.yml`.

`deploy` does not use compose. Its k3d cluster and registry are named `maf-deploy-<hash of the worktree path>` and listen on random loopback ports, so run one `deploy` at a time per worktree.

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
