# Appendix D: Verification and CI

## Verification

### Entry point

```
./verify {doctor|backend|migrations|api|async|search|llm|llm-eval|web|design|mobile|e2e|scaffold|deploy|cloud|all} [--real] [--visual] [--json] [--allow-skip]
```

Pass several layers to run them in order, for example `./verify backend migrations api`.

| Layer | What runs | Needs |
| --- | --- | --- |
| `backend` | ruff (including `S608`), then pytest with xdist. Rollback per test, one database per worker. | Postgres from compose |
| `migrations` | Upgrade from empty, `alembic check`, seeded upgrade, downgrade and upgrade, contract-marker lint, squawk, role check. See [Changing an existing resource](a-backend-and-data.md#changing-an-existing-resource). | Postgres from compose |
| `api` | Checks in `verify/api/` drive the generated client against a live compose stack: sign up, log in, CRUD each resource, check error shapes. Repeats with each supported client snapshot, then runs `oasdiff breaking`. | compose |
| `async` | Publishes events and runs two workers. Asserts that each handler's database writes happened once, a failing handler retried with backoff and returned to `pending`, a handler that always fails landed in `outbox_dead_letter`, and an expired lease did not double the database writes. Asserts one trace spans the request, the outbox insert, and the handler. With workflows, also runs workflow tests on Temporal's time-skipping test server. | compose |
| `search` | v1.1. Contract tests on `FakeSearch` and `PostgresSearch`. `--real` adds OpenSearch. See [Search](i-search-and-extensions.md#search-extension-v11). | compose |
| `llm` | Contract tests against `FakeLLM`. With `--real`, also against `LlamaCppHostLLM` | Node. `--real` needs `llama-server` and the model file |
| `llm-eval` | Eval suite on `LlamaCppHostLLM` (see the next section) | `llama-server`, model file |
| `web` | The template's Playwright suite | compose, browsers |
| `design` | Token outputs match the source, contrast test, axe on web routes. `--visual` adds screenshot diffs. | Node, browsers |
| `mobile` | Maestro flows on a simulator with `FakeLLM` | Simulator, dev build |
| `e2e` | compose up, app on simulator against it, Maestro flow, then asserts backend state. It reads the item through the generated client and reads the outbox row with `docker compose exec db psql`, because no API route exposes the outbox. Asserts the app's `traceparent` trace id reaches the backend. With workflows, one smoke test against a real Temporal server. | compose, simulator |
| `deploy` | Throwaway k3d cluster: build and load image, `helm install`, prestart Job, `/healthz`, `/readyz`, `/api/v1/meta`, API smoke through the generated client, upgrade with rolling update, teardown. See [Environments](g-deployment-and-scaling.md#environments). | Docker, k3d, helm |
| `scaffold` | Runs `new-resource` for a throwaway resource, then `backend` and `api` | compose |
| `all` | Every enabled layer except `llm-eval`, `--real`, and `--visual`. Disabled features print `SKIP`. See [Feature selection](f-upgrades-and-feature-selection.md#feature-selection). | Everything |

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

`./verify all` exits 2 if any layer had a setup error, otherwise 1 if any check failed, otherwise 0. A required layer that was skipped also makes it exit 1, unless `--allow-skip` is passed. See [Environment parity](#environment-parity).

`--json` writes the same result to `verify-out/<layer>.json` for CI.

## Environment parity

Goal: a layer gives the same result on a small agent box, a developer laptop, and CI. The usual gaps are toolchain versions, CPU architecture, and missing resources.

| Gap | Rule |
| --- | --- |
| Toolchain versions | Pinned: `uv.lock` for Python, the JS lockfile, and `.tool-versions` (mise) for Python, Node, and CLI tools such as helm and k3d. `./verify doctor` fails if an installed version differs. |
| Images | Every image a layer uses is pinned by digest in one file: backend, worker, the custom Postgres image, Temporal, flagd. A tag that moves cannot change a result. |
| Where tests run | Tests run inside containers built from those images, not against host toolchains. Simulator layers (`mobile`, `e2e`) are the exception: the simulator runs on the host or a macOS runner. The host needs only Docker (or a compatible runtime) and the pinned CLIs. |
| CPU architecture | Images are built for arm64 and amd64 with `docker buildx`. CI runs on the production architecture, arm64. A dependency with no arm64 build fails the image build. |

### `./verify doctor`

`./verify doctor` checks the box and prints which layers it can run:

- Tool versions against `.tool-versions` and the lockfiles.
- CPU architecture.
- Free RAM and free disk.
- Docker reachable, and the pinned images pullable.
- KVM (`/dev/kvm`) and macOS availability, for simulators.

It exits 2 on a setup error, such as a missing or wrong tool version or no Docker. A capability that is only missing, such as KVM, is reported, not an error.

### Resource tiers

RAM per layer is an estimate, to be measured in PR 2.

| Tier | Layers | Rough RAM (estimate) | Needs |
| --- | --- | --- | --- |
| Small box | `backend`, `api`, `async`, `migrations`, `llm` (fake), `web` | 1 to 2 GB total | Docker |
| Large runner | `e2e`, `deploy`, `llm-eval` and `llm --real`, `mobile` | 4 GB or more for `deploy` and `llm-eval` | Simulator for `mobile` and `e2e`: macOS, or Linux with KVM |

A layer the box cannot run prints `SKIP` with the reason, for example `verify deploy  SKIP  needs 4 GB RAM, box has 1.8 GB`. A `SKIP` is never a pass. `./verify all` exits nonzero if a required layer was skipped, unless `--allow-skip` is passed. Layers of disabled features also print `SKIP`, as in [Feature selection](f-upgrades-and-feature-selection.md#feature-selection), and do not count as required.

### Nightly real deploy

`./verify cloud` is a separate layer from `./verify deploy`. `deploy` uses a throwaway k3d cluster. `cloud` uses a real cloud VM.

1. Provision an ephemeral AWS VM with the prod Terraform module in `infra/terraform/modules/aws`.
2. Deploy the commit's image SHA with `helm upgrade --install`.
3. Run `./verify e2e` against it, over its DNS name and TLS.
4. Destroy everything.

`e2e` drives the app on a simulator, so the nightly job needs a runner with macOS or KVM. The cloud VM only hosts the backend.

Destroy runs in an always-run step, also on failure. Every resource gets a TTL tag, and a scheduled cleanup deletes tagged resources older than the TTL, so a failed destroy cannot leak a VM. Cost: one small Graviton VM and its storage for the length of one run per night. The exact cost is not estimated here. GCP and Azure are not deployed this way, see [Clouds](g-deployment-and-scaling.md#clouds).

PR: `doctor` and the SKIP rules in PR 2, multi-arch images in PR 17, `./verify cloud` in PR 20.

## CI

GitHub Actions.

| Job | Trigger | Runner |
| --- | --- | --- |
| `backend`, `migrations`, `api`, `async`, `llm` (fake), `web`, `design`, `scaffold` | Every PR | `ubuntu-latest` |
| Generated client up to date | Every PR | `ubuntu-latest` |
| `mobile`, `e2e` | Every PR | `macos-latest` |
| `deploy` | PRs that touch `deploy/` or `backend/Dockerfile`, and nightly | `ubuntu-latest` |
| `llm --real`, `llm-eval` | Manual and nightly | Self-hosted or macOS, with cached model |
| `cloud` | Nightly, AWS only | `ubuntu-latest` runner drives Terraform. The VM is arm64. |

Remove these upstream workflows: `deploy.yml`, `deploy-docker-compose.yml`, `create-draft-release.yml`, `prepare-release.yml`, `issue-manager.yml`, `add-to-project.yml`, `smokeshow.yml`, `detect-conflicts.yml`, and `guard-dependencies.yml`. The last one gates dependency PRs on membership in the upstream org. Fold `test-backend.yml`, `playwright.yml`, and `test-docker-compose.yml` into jobs that call `./verify`. Keep `zizmor.yml`. Keep `pre-commit.yml` without its auto-push step, which needs the upstream `tiangolo/pr-push` app. Upstream workflows trigger on pushes to `master`. Retarget every kept workflow to `main`.
