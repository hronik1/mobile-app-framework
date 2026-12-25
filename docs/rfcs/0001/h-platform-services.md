# Appendix H: Platform services

## Platform services

Each service below lives behind an interface in `framework-core`, so the provider can change without touching resource code.

### Caching with request coalescing

Shape: cache-aside through `cache.get_or_load(key, loader, ttl)`.

- Keys: `<resource>:<id>:v<schema version>`. Bumping the version drops old entries after a schema change.
- TTL with ±10% jitter, so entries written together do not expire together.
- Invalidation: the service deletes keys after commit. An outbox handler deletes derived keys, such as lists. A reader that loaded the old value before the commit can still write it back after the delete. The TTL bounds that staleness.
- Coalescing misses: one loader runs per key per process, and other callers wait on its result. Template routes are sync `def` functions running on a thread pool, so this uses a lock and a future per key, not asyncio.
- Across pods, with Valkey: the first pod takes `SET lock:<key> <token> NX PX 5000`. The others wait briefly, then read the cache or load.
- Early refresh: a read near expiry refreshes with a probability that rises as expiry nears, so one caller reloads before the entry expires for everyone.

| Option | Tradeoff |
| --- | --- |
| In-process only (TTL cache and per-key lock) | No new component. Each pod misses on its own, a write on one pod cannot clear other pods' entries, and memory is per pod. |
| Valkey, plus in-process coalescing and a lock in Valkey | Shared entries and cross-pod invalidation and coalescing. Adds a stateful component to k3s: memory, monitoring, one more network hop. |
| Postgres only (unlogged table or materialized views) | No new component. Puts load on the database the cache exists to protect. Unlogged tables are emptied after a crash. |

Decision: ship the interface with the in-process backend. Switch to `cache.backend: valkey` when the backend runs more than one replica. Use Valkey, the BSD-licensed fork, over Redis, whose license changed in 2024 (Redis 8 adds AGPLv3 as an option). Run Valkey without persistence, and fall through to the loader when it is down. Cache an endpoint only after traces show it is hot.

PR: 9, after flags.

Verify: `./verify backend` starts 50 threads that miss one key and asserts the loader ran once. It also checks jitter and invalidation after a write. `./verify deploy` runs two replicas with Valkey and asserts one load across both pods.

### Logs, metrics, and traces with OpenTelemetry

Today `backend/app/main.py` calls `sentry_sdk.init(dsn=..., enable_tracing=True)` when `SENTRY_DSN` is set and `FASTAPI_ENV` is not `development`. There is no logging config and no metrics.

| Signal | Backend | Worker | Mobile | Web |
| --- | --- | --- | --- | --- |
| Traces | FastAPI, SQLAlchemy, and httpx auto-instrumentation | One span per handler, parented from the event row | `traceparent` header on every API call. Client spans opt-in. | `traceparent` header. Client spans opt-in. |
| Metrics | Request rate, errors, and duration per route. Connection pool in use. Cache hit ratio. | Outbox lag (how long the oldest due pending row has waited), dead-letter count, handler duration | Sampled tokens per second and time to first token | None |
| Logs | JSON on stdout with `trace_id`, `span_id`, and request id. No tokens, passwords, or personal data. | Same | Crash reports only | None |

Outbox propagation: the `outbox` table gets a `traceparent text` column. `publish()` writes the current W3C trace context. The worker reads it and starts the handler span as a child, or as a span link when one claim batches several requests.

The OTel Collector runs as a Deployment in the chart and as a compose service in dev. Apps export only OTLP to the collector, so a backend change is a collector config change.

Maturity, per the OpenTelemetry status page: Python traces and metrics are stable, and Python logs are in development. OTel JS works in React Native through its browser build, which needs Metro 0.81.3 or later. React Native is not officially supported, and OTel has paused dedicated React Native work (opentelemetry-js issue #1089). So mobile always propagates `traceparent`, and client spans stay opt-in.

| Telemetry backend | Tradeoff |
| --- | --- |
| Grafana LGTM, self-hosted (Loki, Grafana, Tempo, Mimir or Prometheus) | Open source. Four stateful components on k3s, heavy for one VM. |
| SigNoz, self-hosted | One product for all three signals, built on OTLP. Runs ClickHouse. |
| SaaS (Grafana Cloud, Honeycomb, Datadog) | No operations, free tiers. Cost grows with volume, and data leaves your cluster. |

Decision: OTLP everywhere through the collector. Use the `grafana/otel-lgtm` single container in compose and in `./verify` runs. Production starts on a SaaS free tier, so one VM runs no telemetry stores. Sentry stays optional for error tracking.

PR: 7, after the outbox, which already carries the `traceparent` column.

Verify: `./verify async` runs the collector with a file exporter. A request that publishes an event must produce one trace that holds the HTTP server span, the `INSERT` into `outbox`, and the worker handler span. `./verify e2e` asserts that the trace id from the app's `traceparent` appears in the backend span.

### Feature flags

| Option | Tradeoff |
| --- | --- |
| Consul KV | A mature key-value store with watches. It has no flag concepts: targeting, percentage rollout, and variants are ours to build. HA needs a server quorum. License is BSL since 2023. Service discovery, its other job, is already handled by Kubernetes DNS. |
| OpenFeature SDK with flagd | CNCF projects. flagd evaluates JSON flag definitions, with targeting rules and percentage rollout, from a file, ConfigMap, or URL. Stateless. Flags live in git and change by PR. No UI. |
| OpenFeature with Unleash or GrowthBook, self-hosted | A UI, rollouts, and experiments. One more service with its own database. |
| Postgres table served through `/api/v1/meta` | No new component. Targeting and rollout are ours to build. No standard SDK. |

Decision: the OpenFeature SDK in the backend, so the provider can change. Start with flagd reading `ops/deploy/flags/flags.json`, mounted as a ConfigMap in k3s and as a file in compose. Move to Unleash or GrowthBook, which have OpenFeature providers, if people outside engineering need a UI. Not Consul.

Clients: the backend evaluates flags for the signed-in user and returns them in `/api/v1/meta`. Mobile stores the last values, refreshes at launch and on foreground, and falls back to stored values, then defaults, when offline. Web does the same. Clients never evaluate targeting rules.

Tests: each test sets the OpenFeature `InMemoryProvider` through a `flags({"new_editor": True})` fixture. Maestro and e2e runs use flagd with a test flags file. No test reads a network flag source.

PR: 8. It also adds `/api/v1/meta`.

Verify: `./verify backend` covers evaluation and overrides. `./verify api` reads a flagd value through `/api/v1/meta`. `./verify deploy` checks that `/api/v1/meta` returns a value from the ConfigMap, and returns the new value after the ConfigMap changes.

### Batching from the service to Postgres

Today `backend/app/core/db.py` calls `create_engine(str(settings.DATABASE_URL), pool_pre_ping=True)`. That gives the SQLAlchemy default pool of 5 connections plus 10 overflow per process. Sessions are sync, and routes are `def` functions that FastAPI runs on a thread pool. The image runs `fastapi run --workers 4`, so one pod can open 4 × 15 = 60 connections. Postgres defaults to `max_connections = 100`, so two pods can exceed it.

| Need | Tool |
| --- | --- |
| Connection count | `pool_size` and `max_overflow` from env. Budget: replicas × processes × (pool + overflow), plus workers and the migrator, stays under `max_connections` minus a reserve. Add PgBouncer in transaction mode when the budget breaks. CloudNativePG has a `Pooler` resource for it. PgBouncer 1.21 and later support psycopg's prepared statements in transaction mode through `max_prepared_statements`. |
| Bulk insert | `session.add_all()`. SQLAlchemy 2.0 batches it into multi-row `INSERT ... VALUES ... RETURNING` with psycopg ("insertmanyvalues"). Or `session.execute(insert(Note), rows)`. |
| Large loads, roughly over 10k rows | psycopg `cursor.copy("COPY note (...) FROM STDIN")` |
| N+1 queries | `selectinload` and `joinedload`, with `lazy="raise"` in tests |
| Lookups fanned out across one request | A per-request loader that collects ids and runs one `WHERE id IN (...)` per type, DataLoader-style. Only for lookups that eager loading cannot reach. |
| Outbox | The worker already claims `LIMIT n ... FOR UPDATE SKIP LOCKED`. Handlers can process a batch per event type. |
| Async engine | The template is sync. An async engine helps when many requests wait on I/O. Every route and repo would change, and async sessions cannot lazy-load. |

Recommendation: stay sync. Revisit async only if traces show the thread pool saturated. AnyIO's default limit is 40 threads per process. Size the pool from env, add PgBouncer at scaling ladder steps 3 or 4, use insertmanyvalues for bulk writes, and use `COPY` for imports.

PR: pool settings and the budget check land with the Helm chart (19). The query-count fixture lands with the scaffold (16).

Verify: query-count assertions in `./verify backend`. `./verify deploy` computes the connection budget from the values file and fails if it exceeds `max_connections`.

### Object storage

The stateless invariants in [appendix G](g-deployment-and-scaling.md#stateless-invariants) say uploads go to object storage behind one interface, `put`, `get`, `delete`, and signed URLs. This section defines that interface. Clouds differ: GCS and Azure Blob are not the S3 API, see [Clouds](g-deployment-and-scaling.md#clouds).

The framework owns a small `Storage` interface:

```python
class Storage(Protocol):
    def put(self, key: str, data: bytes, content_type: str) -> None: ...
    def get(self, key: str) -> bytes: ...
    def delete(self, key: str) -> None: ...
    def list(self, prefix: str) -> list[str]: ...
    def presign_upload(
        self, key: str, ttl: timedelta, content_type: str, max_bytes: int | None = None
    ) -> SignedUrl: ...
    def presign_download(self, key: str, ttl: timedelta) -> SignedUrl: ...
```

Upload flow: the mobile app asks the API for an upload ticket, uploads directly to storage, then calls a complete endpoint. See [Uploads and images](#uploads-and-images). A storage event that confirms uploads is a later option.

| Backend for `Storage` | Tradeoff |
| --- | --- |
| obstore (Python bindings for Rust `object_store`) | S3, GCS, Azure, local, and in-memory stores. Sync and async APIs. Signed URLs for S3, GCS, and Azure. No boto3 or cloud SDKs. |
| boto3 or aioboto3 | S3 API only. Covers AWS, R2, MinIO, and the GCS S3-compatible endpoint, not Azure. |
| fsspec | Filesystem-shaped API. Signed URL support differs per backend. |
| Apache Libcloud | Broad provider coverage. Synchronous. |

Recommendation: obstore. The interface uses the sync API, because the routes and the outbox worker are sync.

Findings from the obstore docs and tracker:

- **Signed URLs:** `obstore.sign(store, method, paths, expires_in)` exists, with `SignCapableStore = AzureStore | GCSStore | S3Store` ([obstore sign API](https://developmentseed.org/obstore/latest/api/sign/)). So S3, GCS, and Azure can sign. `LocalStore` and `MemoryStore` cannot.
- **Web identity:** the authentication page lists AWS WebIdentity, which needs `AWS_WEB_IDENTITY_TOKEN_FILE` and `AWS_ROLE_ARN` ([obstore authentication](https://developmentseed.org/obstore/latest/authentication/)). The S3 config documents `role_arn` and `web_identity_token_file` ([obstore AWS S3 API](https://developmentseed.org/obstore/latest/api/store/aws/)). This matches the pod IAM design in [appendix G](g-deployment-and-scaling.md#iam-for-pods-on-k3s).
- **Open issue:** obstore issue [#411](https://github.com/developmentseed/obstore/issues/411) reports a regression with web identity credentials (a TLS certificate error) from version 0.5.0. It was open when checked. `./verify cloud` must prove web identity works with the pinned obstore version.
- **Constraints on signed uploads:** `sign` takes only a method, paths, and expiry. The docs show no way to bind a content type or a maximum size into the signed URL. Presigned POST policies can carry those constraints on S3, but obstore's support for them was not checked. Until checked, the upload worker enforces size and type after the upload completes, by reading the object itself.

Tests and verify:

- An in-memory fake (`MemoryStore` behind `Storage`, with fake signed URLs) for unit tests.
- MinIO in compose and CI as a local S3. MinIO stopped publishing images, so compose pins the `pgsty/minio` community build by digest.
- `./verify cloud` exercises real S3 with per-ServiceAccount IAM: the API role can write the uploads prefix, not the backups prefix.

PR: 9, next to the cache interface.

### Uploads and images

The mobile app never sees anything cloud-specific. It talks only to the API.

**Upload ticket.** `POST /uploads` takes the content type and size. It returns a ticket:

```json
{ "upload_id": "...", "method": "PUT", "url": "...", "headers": {"...": "..."}, "expires_at": "..." }
```

The app sends one plain HTTP request with that method, URL, headers, and the file as the body. Then it calls `POST /uploads/{id}/complete`. S3, GCS, and Azure signed uploads all fit a method, a URL, and headers, so the ticket is the same on every cloud. A single request carries up to about 20 MB, which fits photos. Video needs resumable uploads, and those differ per cloud. Video uploads and players are v1.2.

**Processing.** `complete` enqueues an outbox job. The worker:

1. Reads the real file type from the bytes and rejects anything that is not an image.
2. Enforces the size cap.
3. Strips EXIF metadata, including GPS. Phone photos carry the location where they were taken.
4. Generates the size variants.
5. Runs a moderation hook. The default hook does nothing, and an app plugs in its own.
6. Marks the upload ready.

| Option for variants | Tradeoff |
| --- | --- |
| Generate at upload time (chosen) | Fewer moving parts. A new size needs a reprocess. |
| Resize on request with imgproxy behind the CDN | Any size without a reprocess. One more service to run. Rejected for now. |

**Reads.** A resource carries finished URLs, for example `photo.variants.thumb.url`. A server-side `UrlSigner` interface produces them. Private images get signed URLs. Public images, such as avatars, get plain cached URLs.

| `UrlSigner` backend | Where |
| --- | --- |
| CloudFront signed URLs | AWS |
| MinIO presigned URLs | Local and CI |

The bucket and the CDN domain reach the chart as outputs in `infra/terraform/contract/contract.yaml`. No client sees them. The leak lint blocks cloud identifiers in `mobile/` and the generated clients, see [Module contract and where it lives](g-deployment-and-scaling.md#module-contract-and-where-it-lives).

Verify: `./verify backend` and `./verify api` cover the ticket, the worker, and the fake `UrlSigner`. `./verify cloud` checks a real signed upload and a CDN read on AWS.

PR: 29.
