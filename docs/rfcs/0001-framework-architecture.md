# RFC 0001: Mobile app framework architecture

| Field | Value |
| --- | --- |
| Status | Draft, for review by maintainers |
| Base | `fastapi/full-stack-fastapi-template` at `f8c6c147` (local commit `d3f331e`) |
| Date | 2026-11-29 |

## Summary

This repo becomes a framework for mobile apps with an on-device LLM. It keeps the template's FastAPI backend and React web client. It adds an Expo app, an LLM interface with fake and real runtimes, a Postgres outbox with a worker, durable workflows on Temporal, push notifications, realtime topics with end-to-end encryption, image uploads, two-factor auth, shared design tokens, and one `./verify` command per layer. Merges deploy to pre-prod through Argo CD, and a promotion PR deploys to prod. A new app picks its features (async, web, search, cache, flags, observability, LLM, push, realtime, deploy driver) when it is created and can change them later. Search and extra Postgres extensions are designed in v1 and ship in v1.1. Video and a separate VPN-only support/admin panel ship in v1.2. Apps take framework updates through versioned packages and `copier update`.

## Architecture at a glance

### Runtime data flow

```mermaid
flowchart LR
	subgraph clients[Clients]
		app[Expo app<br/>on-device LLM]
		web[Web client]
	end
	ing[Traefik ingress]
	gw[Realtime gateway pods<br/>WebSocket]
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
	app -. "WebSocket<br/>(useTopic)" .-> ing
	ing -.-> gw
	gw -. "LISTEN, and<br/>read messages" .-> pg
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
	class cache,tmp,wfw,os,gw dim
```

- **How events reach the worker.** Nothing pushes to the worker. It has no Service and receives no traffic. It polls `outbox` and claims a batch with `FOR UPDATE SKIP LOCKED`, so several worker replicas claim different rows. The worker does not use `LISTEN` or `NOTIFY`. Only the realtime `Postgres` broker does, for live fan-out, see [Realtime pub/sub](0001/k-notifications-and-realtime.md#realtime-pubsub).
- **One transaction.** The domain row and its outbox row commit together, so an event exists only if the change committed.
- **Trace.** `publish()` stores the request's W3C `traceparent` on the outbox row. The worker starts the handler span as its child, so one trace covers the request, the outbox insert, and the handler.
- **Handler writes.** Handlers write to Postgres in the same transaction as their `processed_event` row, which makes those writes happen once. Calls to S3 or external APIs happen at least once.
- **Flags.** Flag definitions live in git and reach flagd as a mounted ConfigMap. The API evaluates them through OpenFeature. Clients never talk to flagd. They read evaluated flags from `GET /api/v1/meta` and cache them.
- **Workflows.** A handler can start a Temporal workflow. A separate workflow worker polls Temporal and runs the steps.
- **Grey nodes** are optional or not in v1, and are not on the event path. The API and workers also send traces, metrics, and logs to the OTel Collector (not drawn).

### Deployment in k3s

```mermaid
flowchart TB
	vals["ops/deploy/ in git<br/>chart + values/&lt;env&gt;.yaml<br/>image.digest=&lt;sha256&gt;<br/>flags from ops/deploy/flags/flags.json"] -- "renders and syncs" --> argo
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
		subgraph argocd[argocd]
			argo[Argo CD<br/>Rollouts, Kargo]
		end
		subgraph app["app namespace"]
			ingr[Ingress<br/>host per env]
			sec[Secrets:<br/>DATABASE_URL, SECRET_KEY,<br/>S3 keys]
			pre[Job prestart<br/>Sync hook wave 0,<br/>alembic upgrade head]
			apiSvc[Service api]
			apiD[Rollout api<br/>canary 10/50/100%<br/>backend image]
			wrkD[Deployment worker<br/>backend image,<br/>command app.worker, no Service]
			fSvc[Service flagd]
			fd[Deployment flagd]
			fcm[ConfigMap flags<br/>flags.json]
			pgc["CloudNativePG Cluster postgres<br/>1 primary instance<br/>databases: app<br/>(+ temporal, temporal_visibility)"]
			pvc[(PVC, local-path)]
			vk[Valkey<br/>optional]
			gwD[Deployment realtime-gateway<br/>WebSocket, scaled on connections<br/>no API traffic]
			col[Deployment otel-collector]
			tsch[Job temporal-schema<br/>Sync hook wave 0]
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
	ingr -.-> gwD
	gwD -.-> pgc
	wrkD -- "polls outbox" --> pgc
	pre -- "migrates first" --> pgc
	pgc --> pvc
	op -. manages .-> pgc
	argo -- "applies chart" --> app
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
	class vk,tsch,tSvc,tmp,tui,wfw,osd,lgtm,gwD dim
```

**Namespaces.** The RFC names only "the app namespace". This diagram picks a minimal set: `app` (chart objects and the Postgres cluster), `cnpg-system` (CloudNativePG operator), `cert-manager`, `argocd` (Argo CD, Argo Rollouts, and Kargo), `observability` (optional self-hosted telemetry, off in production with a SaaS backend), and k3s's own `kube-system` (Traefik, local-path). Temporal and OpenSearch, when enabled, run in `app`.

**Reading the diagram.**

- Terraform or OpenTofu creates the VM, DNS, and firewall. cloud-init installs k3s and the Argo CD bootstrap. Argo CD then deploys the chart from this repo. See [Rollout](0001/g-deployment-and-scaling.md#rollout).
- CI pushes the backend image to GHCR, tagged by git SHA. API, worker, workflow worker, and prestart pods pull the same image. Prestart runs `alembic upgrade head` as an Argo CD `Sync` hook in wave 0. It must finish before new API and worker pods roll in wave 1.
- The worker and workflow worker Deployments have no Service, because they receive no requests. The worker polls Postgres. The workflow worker polls Temporal.
- Flag definitions come from `ops/deploy/flags/flags.json`. Helm reads files only inside the chart, so the Argo CD Application passes it as a `fileParameters` entry, and the chart renders the ConfigMap that flagd mounts.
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

## Yardstick

The bar is an app like a swipe-to-match gym-partner finder. It has profiles with photos, a match that sends a push, end-to-end encrypted chat, block and report, and monitoring from the default dashboards and `./deploy status`. Creating, deploying, and monitoring it should be stupidly simple.

The framework does not build that app. The app is the bar. `./verify scaffold --yardstick` measures it in CI: it creates a throwaway app, adds a resource, and deploys to pre-prod. The wall time and the number of commands are tracked per release. See [Verification](0001/d-verification-and-ci.md#entry-point).

## Non-goals

- Publishing to the App Store or Play Store.
- Building any specific app. The repo ships one example app to exercise the framework.
- Calling an LLM from the backend. This RFC covers on-device inference only.
- Kafka or any replayable event log. Debezium into Kafka is future work.
- Search and extra Postgres extensions in v1. v1 designs the slots. v1.1 ships pgvector, PostGIS, and search.
- Video upload and playback. They ship in v1.2, because resumable uploads differ per cloud.
- A support and admin panel in v1. It will ship in v1.2 as a separate app reachable only over a VPN, not inside the public web client.
- Publishing packages to npm or PyPI. That needs maintainer approval first.
- Deploying to GCP or Azure for real. AWS is the default and is deployed nightly. Only the AWS Terraform module exists. GCP and Azure modules are added later as siblings, and a cloud counts as supported only after `./verify cloud` passes on it.

## Decisions and appendices

Each appendix holds the full text of its area. This table lists where each area is and what it decides.

| Area | Appendix | Decision in the appendix |
| --- | --- | --- |
| Repo layout, backend, database provisioning, test isolation, data model workflows (resources, relationships, scaffold, migrations) | [A. Backend and data](0001/a-backend-and-data.md) | Folder per resource, with a small generic base for standard operations. Test isolation by rollback per test, inside a database per xdist worker. Change tables in place with expand and contract. Dual writes by trigger. |
| Async: outbox handlers, scheduled jobs, durable workflows | [B. Async and workflows](0001/b-async-and-workflows.md) | Outbox `@handler` by default. Temporal for durable workflows. In-worker scheduler for scheduled jobs. |
| On-device LLM and LLM quality evaluation | [C. LLM and evals](0001/c-llm-and-evals.md) | One `LLM` interface with `FakeLLM`, `LlamaRnLLM`, and `LlamaCppHostLLM`. Evals score each task and gate regressions. |
| Verification and CI | [D. Verification and CI](0001/d-verification-and-ci.md) | One `./verify` entry point per layer. GitHub Actions runs the layers. k3d cannot show security groups or IAM. `./verify cloud` runs in a sandbox AWS account, nightly and on PRs that touch `infra/` or `ops/deploy/`, with network and IAM probes. Environment parity: digest-pinned images, pinned toolchains, tests inside containers, multi-arch images (arm64 and amd64), and `./verify doctor`. Small-box and large-runner tiers. A skipped layer is never a pass. Auto-merge readiness: Gates 1 to 3, including `RULES.md`, ship in this repo and every scaffolded app. Gates 4 and 5 are set up per repo. Formal verification is optional hardening. |
| Clients (mobile, web), UI design system, starting a new app | [E. Clients and design](0001/e-clients-and-design.md) | Expo dev build for mobile. Trimmed web client stays. `@framework/tokens` as one source. `StyleSheet` with generated tokens on mobile. |
| Upgrades for older apps, feature selection at creation | [F. Upgrades and feature selection](0001/f-upgrades-and-feature-selection.md) | Hybrid: versioned packages for runtime code, `copier update` for the scaffold. Feature questions in `copier.yml`. |
| Deployment and scaling | [G. Deployment and scaling](0001/g-deployment-and-scaling.md) | k3s in production too. Merge to `main` deploys to pre-prod through Argo CD. A promotion PR deploys to prod. `./deploy` fronts two drivers, `actions-argo` and `octopus`. CloudNativePG for in-cluster Postgres. AWS, GCP, and Azure through one Terraform module interface, AWS default. The module contract is co-built in `infra/terraform/modules/` with a hard boundary, proven on AWS, and extracted with `git filter-repo` when a second project needs it.  Pod IAM by self-hosted OIDC issuer with one IAM role per ServiceAccount, plus IMDSv2 hop limit 1. |
| Platform services: cache, OpenTelemetry, feature flags, batching, object storage | [H. Platform services](0001/h-platform-services.md) | In-process cache first, Valkey at more than one replica. OTLP everywhere through the collector. OpenFeature with flagd. Stay sync for database access. Object storage behind our `Storage` interface, obstore recommended. Direct mobile uploads by upload ticket, then a worker processes images. |
| Search, Postgres extensions | [I. Search and extensions](0001/i-search-and-extensions.md) | Search is a derived projection, v1.1, Postgres full text search first. One custom Postgres image everywhere. |
| Security: SQL and prompt injection, authentication, block and report | [J. Security](0001/j-security.md) | Bound parameters and allowlists. Row-level security off by default. Extend the template's auth with two-factor, passkeys, and social login. |
| Push notifications, realtime, end-to-end encryption | [K. Notifications and realtime](0001/k-notifications-and-realtime.md) | `Push` interface with `FakePush`, `ExpoPush`, and `DirectPush`. Notifications are a pipeline on the outbox with a recipient resolver. Settings and categories are declared in code. Postgres holds messages and a `Broker` fans out live updates. A separate gateway serves WebSockets. Topics are `e2ee` or `none`, and chat defaults to `e2ee` with a per-device key and a wrapped message key. |

### Decided from open questions

The maintainers approved these recommendations, so they are now decisions. The number is the former open-question number.

| Former # | Topic | Decision | Details |
| --- | --- | --- | --- |
| 12 | Mobile styling | `StyleSheet` with generated tokens now. Revisit NativeWind when 5.x is stable. | [E](0001/e-clients-and-design.md) |
| 13 | Cloud provider | AWS, GCP, and Azure through Terraform or OpenTofu. AWS is the default: EC2 Graviton, Route 53, S3, RDS later. | [G](0001/g-deployment-and-scaling.md#clouds) |
| 14 | Postgres day one | In-cluster Postgres with CloudNativePG backups. | [G](0001/g-deployment-and-scaling.md) |
| 15 | Backup target | S3 on AWS, or each cloud's native object storage (GCS, Azure Blob). Region is set by the `region` input. | [G](0001/g-deployment-and-scaling.md#clouds) |
| 18 | Code layout | Move `User` and `Item` into `app/resources/`. | [A](0001/a-backend-and-data.md) |
| 19 | API nesting | ID-only in lists and writes, nested in detail. | [A](0001/a-backend-and-data.md) |
| 20 | Row-level security | Off by default, opt-in per table. | [J](0001/j-security.md) |
| 21 | Telemetry backend | SaaS free tier. Sentry stays optional for errors. | [H](0001/h-platform-services.md) |
| 22 | Feature flags | flagd with flags in git, behind the OpenFeature SDK. | [H](0001/h-platform-services.md) |
| 23 | Cache backend | In-process first, Valkey at more than one replica. | [H](0001/h-platform-services.md) |
| 24 | Dual writes for table reshapes | Trigger, unless the transform needs application logic. | [A](0001/a-backend-and-data.md) |
| 25 | Workflow engine | Temporal. Workflows stay opt-in: `async` defaults to `outbox`. | [B](0001/b-async-and-workflows.md) |
| 26 | Temporal storage | Two databases in the existing CloudNativePG cluster on day one. | [B](0001/b-async-and-workflows.md) |
| 27 | Scheduler | In-worker `@schedule`. | [B](0001/b-async-and-workflows.md) |
| 28 | Temporal packaging and UI | Our minimal templates. Temporal UI by `port-forward` only. | [B](0001/b-async-and-workflows.md) |
| 29 | Postgres extensions | One custom Postgres image everywhere. Who generates pgvector embeddings stays open. | [I](0001/i-search-and-extensions.md) |
| 30 | Search backend | Postgres full text search first. Whether OpenSearch is managed or in-cluster, and the v1.1 date, stay open. | [I](0001/i-search-and-extensions.md) |
| new | GCP and Azure Terraform modules | Only `infra/terraform/modules/aws/` exists, cleanly modular. One machine-readable contract file, `infra/terraform/contract/contract.yaml`, declares the inputs and outputs of every cloud module. A `terraform test` asserts the AWS module matches it, and the contract doc is generated from it. A leak lint blocks AWS-specific identifiers outside the AWS module. A new cloud is a sibling `modules/<cloud>/` and counts as supported only after it passes the contract test and `./verify cloud` on that cloud. | [G](0001/g-deployment-and-scaling.md#clouds) |
| new | Rollout tiers | PR CI runs `./verify`. Merge to `main` deploys to pre-prod. A PR that sets `image.digest` in `ops/deploy/values/prod.yaml` promotes to prod, and its review is the approval gate. Prod cadence is on demand at first. Deploys coalesce with a `concurrency` group. | [G](0001/g-deployment-and-scaling.md#rollout) |
| new | Who deploys to production | Argo CD applies what is in git. People approve the promotion PR. No person and no CI job holds a prod kubeconfig. GitHub Environment required reviewers need Enterprise on private repos, so they are not used. | [G](0001/g-deployment-and-scaling.md#rollout) |
| new | Pre-prod | A second small environment from the same Terraform module, in a separate AWS account. `./verify deploy` on k3d stays the PR check. | [G](0001/g-deployment-and-scaling.md#rollout) |
| new | GitOps | Chart and values live in `ops/deploy/`. Argo CD renders in the cluster, and nothing rendered is committed. Pre-prod promotions commit `image.digest` to the branch `env/preprod`, which Argo tracks, so `main` stays protected. Prod promotions are PRs into `main`. The build ignores `ops/deploy/values/**`, so no loop. No Helm `lookup`, enforced by a lint. | [G](0001/g-deployment-and-scaling.md#gitops-with-argo-cd) |
| new | Progressive delivery and rollback | Argo Rollouts canary at 10%, 50%, and 100% with metric analysis and automatic rollback. Kargo promotes. Roll back by moving the image digest. App rollback never runs Terraform. | [G](0001/g-deployment-and-scaling.md#progressive-delivery) |
| new | Deploy command and drivers | `./deploy plan`, `infra`, `promote`, `rollback`, and `status` are idempotent and share `./verify`'s exit codes. Workflows call only `./deploy` and `./verify`. Every driver passes one conformance test. | [G](0001/g-deployment-and-scaling.md#deploy-drivers) |
| new | Deploy driver choice | Copier asks `deploy_driver`, and a repo has exactly one. `actions-argo` is the default and `octopus` is the second. Harness is rejected: it bills per deploy, and agent-driven repos deploy too often for the free tier. | [G](0001/g-deployment-and-scaling.md#deploy-drivers) |
| new | Pre-prod first for infra | Infra applies to pre-prod, passes `./verify cloud --env preprod` and `./verify e2e`, soaks, and only then reaches prod through a promotion PR. A plan-JSON check blocks destroys without a label and a second approval. | [G](0001/g-deployment-and-scaling.md#infra-rollout) |
| new | Push backends | `Push` interface. `ExpoPush` is the default, `DirectPush` talks to APNs and FCM, and `FakePush` serves tests. Copier asks `push`. | [K](0001/k-notifications-and-realtime.md#backends) |
| new | Notification pipeline | App code publishes an event and registers a recipient resolver, a template, and a category. Two outbox stages expand recipients in keyset pages and deliver with a collapse id. | [K](0001/k-notifications-and-realtime.md#from-event-to-delivery) |
| new | Waiting notification policies | Outbox delivers. Digests, scheduled sends, and escalation are Temporal workflows, available only with the Temporal feature. | [K](0001/k-notifications-and-realtime.md#what-waits-is-a-workflow) |
| new | Notification storage | `inbox` categories keep rows in monthly partitions. `ephemeral` categories write no per-user rows. | [K](0001/k-notifications-and-realtime.md#storage) |
| new | Notification settings | Categories in code with defaults, per-channel toggles, quiet hours, per-conversation mute, and a generated settings screen. | [K](0001/k-notifications-and-realtime.md#channels-and-settings) |
| new | Realtime broker | Postgres is the source of truth. `Broker` fans out live updates only. `Postgres` `LISTEN` and `NOTIFY` is the default, `Valkey` is the scale option. Copier asks `realtime`. | [K](0001/k-notifications-and-realtime.md#broker) |
| new | Realtime gateway | WebSockets run in their own Deployment, scaled on connection count. Clients reconnect and catch up by sequence number over REST. | [K](0001/k-notifications-and-realtime.md#gateway-and-clients) |
| new | Topic encryption | Each topic is `e2ee` or `none`, fixed at creation. Chat defaults to `e2ee`. App data defaults to `none`. | [K](0001/k-notifications-and-realtime.md#topics-and-conversations) |
| new | E2EE design | A keypair per device and a wrapped message key, behind a `Cipher` with a versioned envelope. Signal is rejected for its AGPL license. MLS can replace the cipher later. No forward secrecy in v1. | [K](0001/k-notifications-and-realtime.md#end-to-end-encryption) |
| new | Device and group caps | 5 devices per user, 256 recipient devices per `e2ee` message, and 50 members per `e2ee` group. The server enforces them and a lint guards raising them. | [K](0001/k-notifications-and-realtime.md#caps) |
| new | Chat storage | `e2ee` topics delete after delivery. History lives on the device in encrypted SQLite. Server history is a per-topic opt-in. | [K](0001/k-notifications-and-realtime.md#storage-and-retention) |
| new | No P2P chat | A mailbox and a server-sent push are still needed, and WebRTC needs signaling and relays. WebRTC for calls and file transfer is a later opt-in. | [K](0001/k-notifications-and-realtime.md#why-chat-is-not-peer-to-peer) |
| new | Upload ticket | `POST /uploads` returns a method, URL, headers, and expiry. The app does a plain HTTP request, then calls `complete`. The ticket is the same on every cloud. Single request up to about 20 MB. | [H](0001/h-platform-services.md#uploads-and-images) |
| new | Image processing | The worker sniffs the type, caps size, strips EXIF, generates variants at upload time, and runs a moderation hook. imgproxy is rejected for now. | [H](0001/h-platform-services.md#uploads-and-images) |
| new | Image reads | Resources carry finished URLs. A server-side `UrlSigner` has CloudFront and MinIO backends. Bucket and CDN domain are contract outputs. The leak lint covers `mobile/` and the generated clients. | [H](0001/h-platform-services.md#uploads-and-images) |
| new | Authentication | Extend the template's own auth with TOTP and recovery codes, email codes, passkeys, Sign in with Apple and Google, refresh tokens with a device list, and rate limits. No SMS. Ory Kratos and hosted auth are rejected. | [J](0001/j-security.md#authentication) |
| new | Block and report | Framework primitives. `exclude_blocked` filters queries and recipients. Reports publish `report.created` for app moderation. | [J](0001/j-security.md#blocking-and-reporting) |
| new | Yardstick | A swipe-to-match gym-partner finder is the bar for "stupidly simple to create, deploy, and monitor". The framework does not build it. `./verify scaffold --yardstick` tracks time and command count. | [Yardstick](#yardstick) |
| new | Entry-point names | Root commands stay `./verify` and `./deploy`. Their data directories move to `ops/verify/` and `ops/deploy/`, so no file and directory share a name. | [A](0001/a-backend-and-data.md#repo-layout) |
| new | Auto-merge readiness | This repo and every scaffolded app ship Gates 1 to 3 out of the box: behavior-level CI through `./verify` plus a `verify-*` skill, enforced lints and types plus the PR-size and generated-client freshness checks in every layer, `.gitattributes`, and a judgment-only `RULES.md`. Gates 4 (branch protection and `CODEOWNERS`) and 5 (shadow review) are set up per repo. | [D](0001/d-verification-and-ci.md#auto-merge-readiness) |
| new | Releases | v1 is this stack. v1.1 adds pgvector, PostGIS, and search. v1.2 adds video upload and playback and a separate VPN-only support/admin panel. | [I](0001/i-search-and-extensions.md#postgres-extensions), [H](0001/h-platform-services.md#uploads-and-images) |

## PR stack

Each PR includes its `./verify` output as proof. The stack lands together through rebase-merge.

| # | PR | Proof in PR |
| --- | --- | --- |
| 1 | Trim template: drop deploy and upstream-only CI, keep web, add `.env.example` | Existing backend and Playwright tests pass |
| 2 | `./verify` entry point that reads `framework.yml`, `./verify doctor`, resource tiers and SKIP rules, `prestart` service, test isolation (rollback per test, database per xdist worker), `backend` and `api` layers | `./verify backend`, `./verify api` |
| 3 | `./verify migrations`: timeouts, squawk, `oasdiff`, contract-marker lint, extension lint, `app_migrator` and `app_runtime` roles | `./verify migrations` |
| 4 | Backend code layout: move `User` and `Item` to `app/resources/`, `OwnedRepository`, ruff `S608` | `./verify backend api migrations` |
| 5 | Outbox, worker service, handler settings (`queue`, `timeout`, `concurrency`), retention job, `./verify async` | `./verify async` |
| 6 | Jobs without a domain write, `@schedule` scheduler with `dedupe_key` | `./verify async` with a fake clock |
| 7 | OpenTelemetry: instrumentation, JSON logs, `traceparent` on outbox rows, collector and `otel-lgtm` in compose | `./verify async` with the trace assertion |
| 8 | Feature flags: OpenFeature, flagd, `/api/v1/meta` | `./verify backend api` |
| 9 | Cache: interface, in-process coalescing, optional Valkey backend. Object storage: `Storage` interface, obstore, in-memory fake, MinIO in compose | `./verify backend` |
| 10 | Workflows: Temporal wiring, `start_workflow`, `app/workflows/`, workflow worker, compose `temporal` | `./verify async` with workflow tests |
| 11 | Expo shell, generated client into `mobile/`, login, `/api/v1/meta` fetch | App logs in on simulator (screenshot), client diff check |
| 12 | `@framework/tokens`, `tokens.css` for web, mobile base components, `./verify design` | `./verify design`, `./verify web` |
| 13 | `LLM` interface, `FakeLLM`, `./verify llm` | `./verify llm` |
| 14 | llama.rn runtime, `LlamaCppHostLLM`, smoke test, `llm-eval` with `todo-extract` and `injection` | `./verify llm --real`, eval report |
| 15 | Maestro flows, `./verify mobile` and `./verify e2e`, including the Temporal smoke | `./verify mobile`, `./verify e2e` |
| 16 | `./scripts/new-resource` with relationships, `Notebook`, `Note`, and `Tag` generated by it, query-count fixture, `./verify scaffold` | `./verify backend migrations api mobile e2e scaffold` |
| 17 | CI workflows, multi-arch images (arm64 and amd64) with buildx, CI on the prod arch, triggers for `./verify cloud` and Terraform static checks on PRs that touch `infra/` or `ops/deploy/`. Gate 2 holes: `tsc --noEmit` for `frontend/`, Biome on `packages/verify/` and `ops/verify/`, and `.tool-versions` for bun in `pre-commit.yml`. PR hygiene: `.gitattributes`, the PR-size check, and the generated-client freshness check on every PR. `knip` on the TypeScript side if it runs without noise. A judgment-only `RULES.md` in this repo, and `CODEOWNERS` for guardrails and `infra/` | Green Actions run on the PR |
| 18 | Packages, copier template with feature questions, `enable-feature` and `disable-feature`, `init-env`, new-app flow, upgrade path, contract snapshots, `RULES.md`, `.gitattributes`, and the `verify-*` skill in the scaffold | `copier copy`, then an answer-change round trip, then `./verify all` |
| 19 | Helm chart with collector, flagd, optional Valkey, Temporal objects, and `postgres.image`. Argo CD hook annotations and sync waves, `Rollout` for `api`, no-`lookup` lint. `/healthz`, `/readyz`, graceful shutdown, pool budget check, `./verify deploy` on k3d with Argo CD, including the canary upgrade and the rollback drill. | `./verify deploy` |
| 20 | Terraform module contract and AWS module in `infra/terraform/modules/`, the contract file `infra/terraform/contract/contract.yaml` with its `terraform test` and generated doc, the AWS leak lint, cloud-init for k3s, backups, OIDC issuer for pod IAM, manual first deploy (install Argo CD, sync the chart), `./verify cloud` on 2 nodes in a sandbox AWS account with network and IAM probes, Terraform static checks | First manual deploy to the VM, `/healthz` over TLS, one `./verify cloud` run with probe output |
| 21 | `./deploy` contract (`plan`, `infra`, `promote`, `rollback`, `status`), the lint that lets workflows call only `./deploy` and `./verify`, and the driver conformance test | `./verify deploy` |
| 22 | `actions-argo` driver: Argo CD apps and RBAC, Rollouts canary with analysis, Kargo stages, the build-and-deploy workflow with `concurrency` and `paths-ignore`, rendered diff on PRs, rollback runbook | `./verify deploy`, a green pre-prod deploy run |
| 23 | Terraform `envs/sandbox`, `preprod`, and `prod` with revision pins, parity lint, plan-JSON destroy check, `prevent_destroy`, OIDC role per env, mixed infra and app PR check | `./verify deploy`, `./verify cloud`, `./verify cloud --env preprod` |
| 24 | `octopus` driver, the `deploy_driver` copier question, and the one-driver lint | `./verify deploy` (conformance test), nightly run on a free Octopus account |
| 25 | Push: `device_token`, `Push` with `FakePush`, `ExpoPush`, and `DirectPush`, the notification pipeline, categories, settings API and generated screen, receipt job | `./verify push`, `./verify mobile` (tap-to-open from `xcrun simctl push`) |
| 26 | Realtime: `Broker` with `InMemory`, `Postgres`, and `Valkey`, topics with sequence numbers, the gateway Deployment, `useTopic` | `./verify realtime` |
| 27 | `./verify realtime --load`: load generator on k3d | `./verify realtime --load` report |
| 28 | E2EE: `Cipher` with a versioned envelope, device keys, device and group caps with lint, delete-after-delivery, encrypted local history, push payloads | `./verify realtime`, `./verify mobile` |
| 29 | Uploads: ticket API, image worker, `UrlSigner`, CloudFront and MinIO, leak lint extended to `mobile/` | `./verify backend api cloud` |
| 30 | Auth: TOTP and recovery codes, email codes, passkeys, Sign in with Apple and Google, refresh tokens and device list, rate limits and lockout | `./verify backend api mobile` (Maestro: sign up, TOTP, log in) |
| 31 | Block and report | `./verify backend api mobile` |
| 32 | v1.1: extension image, `Database` extensions, pgvector, PostGIS | `./verify migrations backend deploy` |
| 33 | v1.1: `SearchIndex`, Postgres backend, OpenSearch backend, `./verify search` | `./verify search`, `./verify search --real` |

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
12. **pgvector embeddings.** Who generates them, given that the backend LLM path is a non-goal? (The image part of former question 29 is decided.)
13. **OpenSearch hosting and search timing.** If a resource moves to OpenSearch, managed or in the cluster? Is v1.1 the right date for search? (The backend part of former question 30 is decided: Postgres full text search first.)
14. **Feature defaults.** Are the copier defaults right: `push: expo`, `realtime: postgres`, `deploy_driver: actions-argo`, `async: outbox`, `search: none`, `cache: in-process`, `flags: flagd`, `observability: otlp`, `llm: llama.rn`? May `async: none` stay a choice, given it removes scheduled jobs?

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
| GHCR image or cloud credentials leaked from CI | CI holds no kubeconfig, because Argo CD pulls from git. AWS access is by OIDC role per env, and the prod-apply role trusts only `main`. SHA-tagged images. |
| Rewriting test isolation breaks template tests | Port the module-scoped token fixtures in PR 2. Keep the 90% coverage gate from `test-backend.yml`. |
| Code layout diverges from upstream | Upstream changes to `User` and `Item` need manual merges. Decided: move them (former open question 18). |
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
| Cloud infra drift that k3d cannot show: security groups, IAM, and their interplay with k3s | `./verify cloud` in a sandbox AWS account with the prod module, on 2 nodes, nightly and per infra PR. Network and IAM probes, positive and negative. |
| OIDC issuer bucket misconfigured, or signing key rotated | Bucket policy allows public read of two objects only. Delete the OIDC provider before the bucket. A check compares the cluster JWKS with the S3 copy and alerts. |
| Sandbox account drifts from the prod account | Same Terraform module, only account variables differ. Static checks on both. Review the prod plan before apply. |
| E2EE trusts the server's device list | New-device notices, a safety-number check in the UI, and device caps. Key transparency is later work. |
| `LISTEN` and `NOTIFY` contends on commit at high load | The `Broker` interface hides it. Move to the `Valkey` backend. `./verify realtime --load` measures the limit. |
| Notification tables grow without bound | `inbox` rows sit in monthly partitions, dropped by retention. `ephemeral` categories write no per-user rows. |
| An infra PR destroys or replaces stateful resources | Plan-JSON check needs an `allow-destroy` label and a second approval. `prevent_destroy` on stateful resources, S3 versioning, deletion protection. Pre-prod applies first. |
| Pre-prod and prod drift apart | The parity lint allows only node count, instance size, and domain to differ. |
| A commercial deploy driver drifts from its vendor's API | The conformance test runs nightly on a free vendor account, with the API key as a CI secret. |
| An app rollback tries to undo a schema or infra change | App rollback moves only the image digest and never runs Terraform. Schema and infra use expand and contract. |
| Nightly cloud deploy costs money and can leak resources | Always-run destroy, TTL tags with scheduled cleanup, small Graviton VM. |
| The module contract drifts from what the AWS module actually needs | A `terraform test` asserts the AWS module matches `contract.yaml`. The contract doc is generated from that file. |
| AWS specifics leak into the chart or app code | The leak lint in `./verify deploy` fails on AWS identifiers outside `infra/terraform/modules/aws/`, with a small allowlist. |
| The first real GCP or Azure module is still real work | The contract and lint keep the boundary, but the module itself, mostly IAM and workload identity, must be built and proven with `./verify cloud` on that cloud. |
| A dependency has no arm64 build | Multi-arch build fails in CI. Find a replacement or build from source. |
| Agent boxes skip heavy layers and report green | `SKIP` is never a pass. `./verify all` exits nonzero on a skipped required layer unless `--allow-skip`. |
| Upstream template moves on | Backend stays close to upstream. Pull upstream fixes per release. |
