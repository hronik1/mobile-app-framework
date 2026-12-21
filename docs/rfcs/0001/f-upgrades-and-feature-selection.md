# Appendix F: Upgrades and feature selection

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

Publishing to npm or PyPI does not happen without maintainer approval. Until then, apps consume packages through git tags (`git+https://...@framework-core-v0.3.0`) and workspace refs in the example app.

**Scaffold.** Files the app owns come from a copier template: app screens, models, compose files, CI workflows, `RULES.md`, `.gitattributes`, and config. Apps run `copier update` to pull scaffold changes as a 3-way merge. When a major version breaks app code, the release ships a codemod (Python `libcst` or JS `jscodeshift`) and an upgrade guide.

**Release gate.** Every framework release runs `./verify all` on the example app, after both a fresh `copier copy` and a `copier update` from the previous minor version. A release that fails either path does not ship. Each major version gets an upgrade guide in `docs/upgrades/`.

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
push: { type: str, choices: [none, expo, direct], default: expo }
realtime: { type: str, choices: [none, postgres, valkey], default: postgres }
deploy_driver: { type: str, choices: [actions-argo, octopus], default: actions-argo }
```

| Question | Answer | Adds |
| --- | --- | --- |
| `async` | `none` | Nothing. No outbox tables, no worker, no `publish()`. Scheduled jobs are unavailable. |
| | `outbox` | `framework_core.async_`, `app/worker.py`, outbox tables, scheduler. Chart `worker` Deployment. Compose `worker`. `./verify async`. CI `async` job. |
| | `outbox+workflows` | The above plus `app/workflows/`, `app/workflow_worker.py`, the Temporal objects listed in [Durable workflows](b-async-and-workflows.md#durable-workflows), workflow tests, and the e2e smoke. |
| `web` | `false` | Removes `frontend/`, the Playwright suite, and the Dockerfile's web build stage. `./verify web` is off and `design` skips axe. |
| `search` | `postgres` or `opensearch` | `search.py` files, the chosen backend, `./verify search`. `opensearch` adds the OpenSearch chart objects and a compose service. |
| `cache` | `in-process` or `valkey` | `valkey` adds the Valkey Deployment and compose service. `none` makes `cache.get_or_load` call the loader directly. |
| `flags` | `none` | `/api/v1/meta` returns empty flags. No flagd, no ConfigMap. |
| `observability` | `otlp` or `lgtm` | A collector exporting to `OTEL_EXPORTER_OTLP_ENDPOINT`. `lgtm` adds `otel-lgtm` in compose. `none` removes the collector. |
| `llm` | `none` | Removes `mobile/src/llm`, `./verify llm`, `llm-eval`, and the evals folder. |
| `push` | `expo` or `direct` | `device_token`, the `Push` backend, the notification pipeline, categories and settings API, the generated settings screen, `./verify push`. Needs `async: outbox` or more. `none` removes them. See [Push notifications](k-notifications-and-realtime.md#push-notifications). |
| `realtime` | `postgres` or `valkey` | The `Broker`, topic and message tables, the realtime gateway Deployment, `useTopic`, the `Cipher`, `./verify realtime`. `valkey` adds the Valkey Deployment. Needs `async: outbox` or more for offline push. `none` removes them. See [Realtime pub/sub](k-notifications-and-realtime.md#realtime-pubsub). |
| `deploy_driver` | `actions-argo` or `octopus` | The chosen driver's files under `ops/deploy/drivers/`, its workflows, and its conformance job. Exactly one driver exists per repo. See [Deploy drivers](g-deployment-and-scaling.md#deploy-drivers). |

Always on, the core:

- The backend with auth, users, Postgres, Alembic, `prestart`, and the generated clients.
- The Expo shell and the design tokens.
- `/api/v1/meta`, OpenTelemetry instrumentation, and JSON logs. With `observability: none` the exporter is off. The code stays.
- The `./verify` runner and the layers `backend`, `migrations`, `api`, `design`, `mobile`, `e2e`, `scaffold`, and `deploy`.
- The Helm chart core, compose, base CI, and Terraform.

Copier writes the answers into `framework.yml`:

```yaml
features: { async: outbox, web: true, search: none, cache: in-process, flags: flagd, observability: otlp, llm: llama.rn, push: expo, realtime: postgres, deploy_driver: actions-argo }
```

`./verify all` runs only enabled layers. A disabled layer prints `verify search  SKIP  feature off` and does not change the exit code. CI jobs for disabled layers are not rendered.

Opt in later:

1. Run `copier update --data async=outbox+workflows`, or edit `.copier-answers.yml` and run `copier update`.
2. Copier renders the old answers at the old template version and the new answers at the new one, then merges the difference. New files, chart values, compose services, and `framework.yml` changes appear. Files you edited conflict, and you resolve them.
3. A `_tasks` hook runs `scripts/enable-feature <name>`. For `outbox` it runs `alembic revision --autogenerate -m "enable outbox"`, because the framework tables are now imported. You review that migration as usual. Workflows need no app-database migration, since the chart creates the Temporal databases.
4. Run `./verify all`. The new layer now runs.

Opt out later: change the answer to the smaller option and run `copier update`. Copier removes generated files you did not edit. Code that still imports a removed module fails `./verify backend`. Data is not dropped. `scripts/disable-feature <name>` writes a `# phase: contract` migration that drops the tables, and you run it only after you confirm the data is not needed. The Temporal databases stay until you drop them.

Verify: `./verify scaffold` generates an app with every optional feature off, then turns each one on and off in turn, and runs `./verify all` after each change. Copier's answer-change behavior is the part to prove, so that test lands in PR 18.
