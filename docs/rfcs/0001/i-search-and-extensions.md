# Appendix I: Search and extensions

## Search (extension, v1.1)

Search is not part of the ORM. Postgres stays the source of truth. The search index is a derived projection that the app can rebuild from Postgres at any time. v1.1 ships it, because it needs outbox handlers and an `updated_at` column. v1 designs the slot: the `search` feature flag in `framework.yml`, the `SearchIndex` interface in `framework-core`, and a `search.py` file per resource folder.

Shape, per searchable resource:

```python
class NoteIndex(SearchIndex[Note]):
    name = "notes"
    mapping = {
        "title": "text",
        "body": "text",
        "owner_id": "keyword",
        "updated_at": "date",
    }

    def document(self, note: Note) -> dict: ...
    def version(self, note: Note) -> int: ...  # from updated_at
```

The template tables have `created_at` only (`Item`, `User`). A searchable resource adds `updated_at`, and the scaffold gets a `--search` flag that does so.

| Concern | Design |
| --- | --- |
| Sync | The service publishes `note.changed` and `note.deleted` in the write transaction. The handler loads the current row. A missing row deletes the document. Otherwise it upserts with external versioning, so an older event cannot overwrite a newer document. Handlers are idempotent and tolerate any order. |
| Full reindex | Build `notes_v<N>` from Postgres in keyset batches. Meanwhile events keep updating the live index. When the build ends, replay rows changed since it started, then move the `notes` alias to the new index in one atomic call. No downtime. |
| Query API | `search.query("notes", text, filters, page)` returns ids and highlights. The route loads rows from Postgres through the repository, so ownership checks still run. Every query filters on `owner_id`. |
| Consistency | Eventual. Lag is the poll interval plus handler time, normally seconds. The UI shows the user's own writes from Postgres, not from search. |
| Tests | `FakeSearch` (in memory) for unit tests. The same contract tests run on the real backend. |

Backends:

| Option | Tradeoff |
| --- | --- |
| Postgres full text search and `pg_trgm` | No new component. A generated `tsvector` column with a GIN index is consistent with the row, so no sync and no lag. Ranking, prefix, and trigram fuzzy matching work. Weaker relevance tuning, no BM25, slower facets, and queries load the primary. `pg_trgm` is an extension, so it goes through the extension slot. |
| OpenSearch (Apache 2.0) | Relevance tuning, analyzers, typo tolerance, facets, and scale beyond one primary. A JVM service. Plan 2 GB or more of memory, an estimate not measured. It needs `vm.max_map_count` of at least 262144 on the host. Single node is fine for dev. On one k3s VM it competes with Postgres, so use managed OpenSearch or a separate node in production. |
| Elasticsearch | The same capabilities. The default distribution uses the Elastic License 2.0, and the source is also under SSPL and, since 2024, AGPLv3. Prefer OpenSearch on license grounds. |
| Debezium for sync | Replaces the per-write events with CDC. Needs Kafka Connect. Revisit with Kafka. |

Decision: ship `SearchIndex` with two backends. The default answer to the copier question is `postgres`, because it may be enough and costs nothing to run. Move a resource to OpenSearch when you need facets, typo tolerance, or relevance tuning beyond what `ts_rank` gives, or when search queries load the primary. The interface lets one resource move at a time.

Verify: `./verify search` runs the contract tests on `FakeSearch` and on `PostgresSearch` against compose on every PR. A write then a query finds the row. A delete removes it. Reordered events leave the newest version. A reindex during writes loses nothing. `--real` repeats them on OpenSearch nightly.

PR: 33 (v1.1).

### Postgres extensions

The slot ships in v1. v1.1 ships pgvector and PostGIS. PostGIS serves location queries such as "people near me". The backend LLM path is out of scope, so open question 12 asks who generates embeddings.

| Piece | Design |
| --- | --- |
| One image everywhere | `POSTGRES_IMAGE` feeds the compose `db` service and CI. The chart sets the same image as CloudNativePG `spec.imageName` through `postgres.image`. We build it from `ghcr.io/cloudnative-pg/postgresql:18` plus the extension packages, push it to GHCR, and pin it by digest. |
| Creating extensions | Never in Alembic. `app_migrator` is not a superuser, so `CREATE EXTENSION` there fails. k3s: a CloudNativePG `Database` resource with `spec.extensions`, which also works on a running cluster. `postInitApplicationSQL` runs only at first bootstrap. Compose and CI: `docker-entrypoint-initdb.d/00-extensions.sql`. |
| Migrations | Alembic only uses what exists: a `Vector` column, or `CREATE INDEX ... USING hnsw`. |
| Test databases | `app_test_template` creates every declared extension as a superuser, then migrates. Each pytest worker clones it, so every clone has them. |
| Declaration | `backend/extensions.txt` lists names, for example `vector` and `postgis`. It feeds the image build, the init SQL, the `Database` resource, and the template database. |
| Lint | `./verify migrations` fails on any `CREATE EXTENSION` in a migration. It also migrates a database that has only the declared extensions, so an undeclared use fails with "type does not exist". |
| Managed Postgres later | Check the provider's extension allowlist and versions before the move. |

Alternative: CloudNativePG ImageVolume extensions, with a stock Postgres image plus small extension images. It needs Postgres 18, containerd 2.1 or later, and Kubernetes 1.35 (feature gate on 1.33 and 1.34). Compose cannot mount image volumes, so compose and k3s would run different artifacts. Decision: one custom image now. Revisit when the k3s release defaults to ImageVolume.

PR: 32 (v1.1).
