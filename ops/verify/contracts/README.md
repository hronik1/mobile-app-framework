# API contract snapshots

`openapi.json` is the OpenAPI spec that clients were built against. `backend/scripts/check-migrations.sh` runs `oasdiff breaking` from this snapshot to the current spec, and fails on a breaking change.

When a breaking change is allowed, after every client that uses the old shape is below the minimum supported version, refresh the snapshot:

```
cd backend && python -c "import app.main, json; print(json.dumps(app.main.app.openapi(), indent=2, sort_keys=True))" > ../ops/verify/contracts/openapi.json
```

See [Changing an existing resource](../../docs/rfcs/0001/a-backend-and-data.md#changing-an-existing-resource).

Each mobile release also adds `mobile-<version>/`, a copy of that release's `openapi.json` and `mobile/src/client/`. `./verify api` checks every snapshot at or above the minimum supported app version, see [Old-client contract test](../../docs/rfcs/0001/a-backend-and-data.md#changing-an-existing-resource).
