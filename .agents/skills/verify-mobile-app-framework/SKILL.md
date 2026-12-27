---
name: verify-mobile-app-framework
description: Prove behavior of this repo and apps scaffolded from it with ./verify. Use when checking a change, before pushing, or when a PR needs verification proof.
---

# Verify this repo

Run commands from the repo root. Each layer prints one summary line. Paste those lines into the PR as proof. Full output is in `verify-out/<layer>.log`. Layer details live in [ops/verify/README.md](../../../ops/verify/README.md).

## Commands

| Command | What green proves | What green does not prove |
| --- | --- | --- |
| `./verify doctor` | Pinned bun, a reachable Docker daemon, and Compose 2.20+ are present. Lists which layers this box can run. | No app behavior. |
| `./verify backend` | Backend image builds, ruff passes, and Pytest passes with the coverage gate against Postgres. | Migrations from older schemas, and HTTP contracts seen by clients. |
| `./verify migrations` | Upgrade from empty, `alembic check`, downgrade and upgrade, runtime role limits, migration lints, and no breaking OpenAPI change against `ops/verify/contracts/openapi.json`. | That old mobile builds still work. `api` checks those snapshots. |
| `./verify api` | The running stack answers the current generated client, serves the flagd flag and the 426 for old app versions, and stays compatible with each `ops/verify/contracts/mobile-<version>/` snapshot at or above the minimum supported version. | UI behavior, and client versions below the minimum. |
| `./verify llm` | LLM contract, unit, and assistant UI tests pass with the fake runtime, plus mobile types and lint. | Real model output. |
| `./verify llm --real` | The contract tests also pass against `llama-server` with the pinned small GGUF. | Model quality. Use `llm-eval`. |
| `./verify llm-eval` | Eval pass rates meet their bars and baselines on the pinned eval model. `./verify all` leaves it out. | On-device runtime behavior on a phone. |
| `./verify mobile` | Maestro flows are valid and, with a booted simulator and `maestro`, the flows pass against the compose backend, including the 426 upgrade flow. | Anything when it prints `SKIP`. A skip exits 1 unless `--allow-skip` is passed. |
| `bun ops/verify/mobile-web.ts` | The Expo Web build passes the mobile web spec. It is not a `./verify` layer. | Native simulator behavior. |
| `./verify e2e` | Sign-in, item creation, and the assistant work through the app, the item is readable through the mobile client, the outbox row exists, and the trace id reaches the backend span. | Real LLM answers. The flow uses `FakeLLM`. |
| `./verify scaffold` | `new-resource` output passes `backend`, `migrations`, and `api` in a temporary worktree at `HEAD`. | Uncommitted changes, and copier app generation. |
| `./verify deploy --static` | The chart lints and renders for `ci`, `preprod`, and `prod`, with digest pins, sync waves, and the connection budget. | That anything runs. |
| `./verify deploy` | Argo CD syncs the chart on a throwaway k3d cluster, a canary upgrade drops no request, and a broken revision aborts and rolls back. Needs Docker and about 6 GB of RAM. | Terraform, cloud networking and IAM, Let's Encrypt, `preprod` and `prod` sizes, and old schemas. |
| `./verify all` | Every built layer that `framework.yml` enables passes. | `llm-eval`, skipped layers, and layers not built yet. |

## Before pushing

1. Run `./verify doctor`.
2. Run the layers your change touches, then `./verify all` when the box can run them.
3. Run `uv run prek run --from-ref origin/main --to-ref HEAD`.
4. Say what green does not prove.

## Scaffolded apps

`copier copy` writes `.copier-answers.yml`. `scripts/init-env` writes `.env` with fresh secrets and keeps an existing `.env` unless `--force` is passed. `scripts/enable-feature <name>` and `scripts/disable-feature <name>` change one feature answer through `copier update` and refresh `framework.yml`. Commit or stash first, because `copier update` refuses a dirty tree.
