# Appendix D: Verification and CI

## Verification

### Entry point

```
./verify {doctor|backend|migrations|api|async|push|realtime|search|llm|llm-eval|web|design|mobile|e2e|scaffold|deploy|cloud|all} [--real] [--visual] [--json] [--allow-skip]
```

Pass several layers to run them in order, for example `./verify backend migrations api`.

| Layer | What runs | Needs |
| --- | --- | --- |
| `backend` | ruff (including `S608`), then pytest with xdist. Rollback per test, one database per worker. | Postgres from compose |
| `migrations` | Upgrade from empty, `alembic check`, seeded upgrade, downgrade and upgrade, contract-marker lint, squawk, role check. See [Changing an existing resource](a-backend-and-data.md#changing-an-existing-resource). | Postgres from compose |
| `api` | Checks in `ops/verify/api/` drive the generated client against a live compose stack: sign up, log in, CRUD each resource, check error shapes. Repeats with each supported client snapshot, then runs `oasdiff breaking`. | compose |
| `async` | Publishes events and runs two workers. Asserts that each handler's database writes happened once, a failing handler retried with backoff and returned to `pending`, a handler that always fails landed in `outbox_dead_letter`, and an expired lease did not double the database writes. Asserts one trace spans the request, the outbox insert, and the handler. With workflows, also runs workflow tests on Temporal's time-skipping test server. | compose |
| `push` | Contract tests on `FakePush` and the notification pipeline. `--real` sends one real notification. See [Push notifications](k-notifications-and-realtime.md#push-notifications). | compose |
| `realtime` | Broker contract tests, subscribe access check, reconnect catch-up, device and group caps, multi-device cipher round trip, no plaintext stored for `e2ee` topics. `--real` adds Valkey. `--load` runs a load generator on k3d and reports connections and messages per second per gateway pod. See [Realtime pub/sub](k-notifications-and-realtime.md#realtime-pubsub). | compose. `--load` needs k3d. |
| `search` | v1.1. Contract tests on `FakeSearch` and `PostgresSearch`. `--real` adds OpenSearch. See [Search](i-search-and-extensions.md#search-extension-v11). | compose |
| `llm` | Contract tests against `FakeLLM`. With `--real`, also against `LlamaCppHostLLM` | Node. `--real` needs `llama-server` and the model file |
| `llm-eval` | Eval suite on `LlamaCppHostLLM` (see the next section) | `llama-server`, model file |
| `web` | The template's Playwright suite | compose, browsers |
| `design` | Token outputs match the source, contrast test, axe on web routes. `--visual` adds screenshot diffs. | Node, browsers |
| `mobile` | Maestro flows on a simulator with `FakeLLM`. A push sent with `xcrun simctl push` opens the right screen. | Simulator, dev build |
| `e2e` | compose up, app on simulator against it, Maestro flow, then asserts backend state. It reads the item through the generated client and reads the outbox row with `docker compose exec db psql`, because no API route exposes the outbox. Asserts the app's `traceparent` trace id reaches the backend. With workflows, one smoke test against a real Temporal server. | compose, simulator |
| `deploy` | Driver conformance test on k3d. Workflow lint: workflows call only `./deploy` and `./verify`. One-driver lint. Cloud-leak lint: no AWS-specific identifiers outside `infra/terraform/modules/aws/`. No `lookup` in the chart. Throwaway k3d cluster with Argo CD: build and load image, sync the chart, prestart Job, `/healthz`, `/readyz`, `/api/v1/meta`, API smoke through the generated client, canary upgrade by digest bump, rollback drill, teardown. See [Environments](g-deployment-and-scaling.md#environments). | Docker, k3d, helm (only to render) |
| `scaffold` | Runs `new-resource` for a throwaway resource, then `backend` and `api`. `--yardstick` creates a throwaway app from the copier template, adds a resource, deploys it to a throwaway namespace in pre-prod through `./deploy`, and reports wall time and command count. CI tracks both per release. | compose. `--yardstick` needs pre-prod. |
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

### Nightly and per-PR cloud verification

`./verify cloud` is a separate layer from `./verify deploy`. `deploy` uses a throwaway k3d cluster. `cloud` uses real AWS resources. k3d cannot show security groups, IAM, or their interplay with k3s, see [Cloud infrastructure drift](g-deployment-and-scaling.md#cloud-infrastructure-drift-network-and-iam).

When it runs: nightly, and on every PR that touches `infra/` or `ops/deploy/`.

Where: a separate sandbox AWS account. It uses the exact prod Terraform module in `infra/terraform/modules/aws`. Only account-level variables differ: account, DNS zone, bucket names, and size. The same probes also run against the persistent pre-prod environment after each infra apply, as `./verify cloud --env preprod`, see [Infra rollout](g-deployment-and-scaling.md#infra-rollout).

Shape: 2 nodes, 1 server and 1 agent, so inter-node security group rules are exercised. Day-one production is one node, so the sandbox runs one node more than production.

Steps:

1. `terraform apply` the prod module in the sandbox account.
2. Deploy the commit's image SHA with the same digest bump and Argo CD sync that pre-prod uses.
3. Run `./verify e2e` against it, over its DNS name and TLS.
4. Run the network probes and the IAM probes below.
5. Destroy everything.

`e2e` drives the app on a simulator, so the job needs a runner with macOS or KVM. The cloud VMs only host the backend.

Cleanup: destroy runs in an always-run step, also on failure. Every resource gets a TTL tag. A scheduled leak sweeper, for example `aws-nuke`, deletes tagged resources older than the TTL, and it is configured to run only in the sandbox account. Cost: two small Graviton VMs and their storage for the length of one run, per night and per matching PR. The exact cost is not estimated here. GCP and Azure are not deployed this way, see [Clouds](g-deployment-and-scaling.md#clouds).

#### Network probes

Each probe tries a TCP or UDP connection and expects success or failure. A probe that gets the opposite result fails the layer.

| Probe | From | Target | Expect |
| --- | --- | --- | --- |
| Web | Outside, the CI runner | 80, 443 on the public address | Open |
| Cluster ports from internet | Outside | 6443, 10250, 8472/udp, Postgres 5432, flagd, Temporal 7233 | Not reachable |
| Kubernetes API between nodes | Agent node | Server node, 6443 | Open |
| Kubelet between nodes | Each node | The other node, 10250 | Open |
| Flannel VXLAN between nodes | Each node | The other node, 8472/udp | Open |
| etcd | Server nodes | 2379-2380 | Open only with HA etcd. Day one has one server, so this probe is skipped. |

"Inside" probes run from a pod with host networking on each node, or over SSH. Postgres, flagd, and Temporal are ClusterIP services, so "from internet" means their ports on the node addresses. The port list is in [k3s ports](g-deployment-and-scaling.md#k3s-ports).

#### IAM probes

Each probe runs inside a pod that uses the role under test, and asserts both allowed and denied actions. A denied action that succeeds fails the layer.

| Role | Must succeed | Must fail |
| --- | --- | --- |
| API | Read and write objects under its uploads prefix | Read or write the backups prefix. Delete backups. |
| CloudNativePG backup | Write the backups prefix | Write or delete outside the backups prefix. Touch uploads. |
| Worker | Only what its handlers need | Everything else it might reach |
| Any pod | Use its own role through the OIDC issuer | Get credentials from the node role through IMDS |

#### Static checks

On every PR that touches `infra/`:

- `terraform validate`
- `tflint`
- `checkov` or `trivy config`
- IAM policy validation with IAM Access Analyzer `validate-policy`
- `terraform plan` for `preprod` and `prod`, posted to the PR
- A destroy and replace check on the plan JSON, see [Infra rollout](g-deployment-and-scaling.md#infra-rollout)

These catch syntax, schema, and known misconfiguration. They do not prove that AWS enforces the result. LocalStack is not trusted for IAM or security group enforcement and is not used as proof.

PR: `./verify cloud`, the probes, and the static checks in PR 20. The CI triggers for PRs that touch `infra/` go in the CI PR, 17, if it lands first, otherwise in PR 20.

## CI

GitHub Actions.

| Job | Trigger | Runner |
| --- | --- | --- |
| `backend`, `migrations`, `api`, `async`, `llm` (fake), `web`, `design`, `scaffold` | Every PR | `ubuntu-latest` |
| Generated client up to date | Every PR | `ubuntu-latest` |
| `mobile`, `e2e` | Every PR | `macos-latest` |
| `deploy` | PRs that touch `ops/deploy/` or `backend/Dockerfile`, and nightly | `ubuntu-latest` |
| Rendered chart diff per env | PRs that touch `ops/deploy/`. Posted as a PR comment. | `ubuntu-latest` |
| Build and deploy to pre-prod | Merge to `main`, ignoring `ops/deploy/values/**`. One `concurrency` group with `cancel-in-progress`. | `ubuntu-latest` |
| Prod promotion PR | Opened on demand by `./deploy promote prod <digest>` against `main`. Merging it deploys. | `ubuntu-latest` |
| `llm --real`, `llm-eval` | Manual and nightly | Self-hosted or macOS, with cached model |
| `cloud` | Nightly, and PRs that touch `infra/` or `ops/deploy/`. AWS sandbox account only. | `ubuntu-latest` runner drives Terraform. The VMs are arm64. |
| Terraform static checks and plan-JSON destroy check | PRs that touch `infra/` | `ubuntu-latest` |
| Terraform plan, `preprod` and `prod` | PRs that touch `infra/`. Posted to the PR. | `ubuntu-latest`, OIDC role per env |
| Terraform apply, pre-prod | Merge to `main` that touches `infra/` | `ubuntu-latest`, pre-prod OIDC role |
| `deploy` conformance test, commercial driver | Nightly, on a free vendor account. The API key is a CI secret. | `ubuntu-latest` |
| Terraform apply, prod | Merge of an infra promotion PR. The role trusts only `main`. | `ubuntu-latest`, prod OIDC role |

Remove these upstream workflows: `deploy.yml`, `deploy-docker-compose.yml`, `create-draft-release.yml`, `prepare-release.yml`, `issue-manager.yml`, `add-to-project.yml`, `smokeshow.yml`, `detect-conflicts.yml`, and `guard-dependencies.yml`. The last one gates dependency PRs on membership in the upstream org. Fold `test-backend.yml`, `playwright.yml`, and `test-docker-compose.yml` into jobs that call `./verify`. Keep `zizmor.yml`. Keep `pre-commit.yml` without its auto-push step, which needs the upstream `tiangolo/pr-push` app. Upstream workflows trigger on pushes to `master`. Retarget every kept workflow to `main`.

## Auto-merge readiness

This repo and every app that copier creates from it aim to pass the five `auto-merge-readiness` gates. Gates 1 to 3 ship in git, so every scaffolded app has them from its first commit. Gates 4 and 5 live in GitHub settings and review history, so each repo sets them up after creation.

| Gate | Requirement | Where it comes from | Ships out of the box |
| --- | --- | --- | --- |
| 1 | Behavior-level CI | `./verify` runs real behavior checks as required CI checks, see [Entry point](#entry-point) and [CI](#ci). A repo-local `verify-*` skill, generated with `create-verification-skill`, tells agents which command proves which behavior. | Yes |
| 2 | Enforced lints, types, and PR hygiene | Formatting, static analysis, and type checks fail CI in every layer. A PR-size check caps non-generated diffs, and a freshness check catches hand-edited generated clients. See [Enforced lints and types](#enforced-lints-and-types) and [PR hygiene](#pr-hygiene). | Yes |
| 3 | Written repo rules | One short `RULES.md` at the repo root, see [Written repo rules](#written-repo-rules). | Yes |
| 4 | Branch protection and a separate reviewer | GitHub branch protection on `main` requires green CI and approval from a reviewer who is not the author, and blocks force-pushes. `CODEOWNERS` covers the guardrail files (`.github/workflows/`, lint and type configs, `./verify`, `ops/verify/`, `.gitattributes`, and `RULES.md`) and `infra/`. | No, per repo |
| 5 | Clean shadow record | About two weeks of shadow review, or a representative run of PRs, with every human miss encoded back into a lint, test, or rule. The repo graduates to auto-merge after that. | No, per repo |

### Enforced lints and types

Every lint and type check runs in CI and fails the build. No check is advisory only. The checks below are part of Gate 2:

- `frontend/`: `tsc --noEmit`, next to the existing Biome check.
- `packages/verify/` and `ops/verify/`: Biome, next to their existing `tsc` check.
- CI workflows read tool versions from `.tool-versions` and never hardcode them. `pre-commit.yml` reads its bun version from that file.
- The cloud-leak lint, see [Clouds](g-deployment-and-scaling.md#clouds).
- The workflow lint, which allows workflows to call only `./deploy` and `./verify`, see [Deploy drivers](g-deployment-and-scaling.md#deploy-drivers).
- Mobile lints, such as the accessibility lint on `mobile/`, see [UI design system](e-clients-and-design.md#ui-design-system).
- Import boundaries between layers, and a lint that bans server and cloud SDKs in `mobile/`.
- `knip` for unused exports and dead code on the TypeScript and Expo side. It is situational. Add it only where it runs without false-positive noise.

When a human reviewer catches a rule violation, the same PR adds a lint, type, or test that fails on that violation, so the catch cannot recur. A miss found in shadow review is encoded the same way.

### Written repo rules

`RULES.md` ships in this repo and in the copier scaffold, and `copier update` carries changes to it into older apps. It stays tiny. Other docs link to `RULES.md` instead of copying its rules.

`RULES.md` holds judgment-only, repo-specific, falsifiable invariants and nothing else:

- Product and scope anti-goals, such as the [non-goals](../0001-framework-architecture.md#non-goals).
- Operational boundaries, such as who approves a publish to npm or PyPI.
- Security and design invariants on new code paths that static analysis cannot decide, such as what a new resource must never expose.
- Scope tripwires. A PR that touches any of these goes to a maintainer for review, even after auto-merge is on:
  - Guardrails: CI workflows, lint and type configs, verification scripts, `.gitattributes`, `RULES.md`, and branch protection.
  - Dependencies and lockfiles.
  - Permissions, secrets, auth, and security boundaries.
  - Breaking changes to the public CLI, API, or schema.
  - Diffs over the [PR-size hard cap](#pr-hygiene).

A `/no-prose` pass comes before `RULES.md` is written, and again whenever a rule is added. Any rule that a tool can check moves into a lint, static analysis, a type, or a test, and stays out of `RULES.md`. Examples are import boundaries, banned server SDKs in `mobile/` (see [Uploads and images](h-platform-services.md#uploads-and-images)), format and schema invariants, the workflow lint that makes `./verify` the single CI entry point, and the expand-and-contract migration rules (see [Changing an existing resource](a-backend-and-data.md#changing-an-existing-resource)). `RULES.md` may link to such a check, but it does not restate it.

### PR hygiene

- **Generated files.** `.gitattributes` marks only pure generated files with `linguist-generated=true`: `frontend/src/client/**`, `mobile/src/client/**`, other generated OpenAPI clients, `uv.lock`, and `bun.lock`. One-shot scaffolds that people edit afterward, such as the output of `./scripts/new-resource`, are never marked. `.gitattributes` ships in this repo and in the copier scaffold.
- **PR size.** A fast CI check counts changed lines and files, and skips files that `git check-attr linguist-generated` reports as generated. A PR targets at most 400 non-generated lines and 10 non-generated files. The hard cap is 800 lines and 20 files. A PR over the cap fails the check unless it carries the `needs-human-review` label. That label is the escape hatch for a genuinely unsplittable change, such as a mechanical rename or a formatter sweep. Such a PR may instead explain in its body why it cannot be split.
- **Generated client freshness.** A CI check runs the client generator (`./scripts/generate-client.sh`) and then `git diff --exit-code` on the client paths. It runs on every PR, including PRs that edit only the generated client paths, so a hand edit to `frontend/src/client/` or `mobile/src/client/` fails CI.

### Optional formal verification

`create-formal-verification-skill` adds optional hardening for high-stakes state machines and protocols, where a bug costs the most and tests reach the least. Candidates in this design:

- Outbox and notification fan-out: idempotent handling and keyset paging, see [Async](b-async-and-workflows.md#async-outbox-handlers-and-workflows) and [From event to delivery](k-notifications-and-realtime.md#from-event-to-delivery).
- Realtime sequence ordering, and E2EE device key rotation and revocation, see [Realtime pub/sub](k-notifications-and-realtime.md#realtime-pubsub).
- Kargo promotion and rollback between pre-prod and prod, see [Progressive delivery](g-deployment-and-scaling.md#progressive-delivery).

None of the five gates requires formal verification.
