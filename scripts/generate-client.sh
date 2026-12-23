#! /usr/bin/env bash

set -e
set -x

# Settings reads .env, which is gitignored. Fall back to the committed example.
[ -f .env ] || cp .env.example .env

cd backend
FASTAPI_ENV=development uv run python -c "import app.main; import json; print(json.dumps(app.main.app.openapi()))" > ../openapi.json
cd ..
mv openapi.json frontend/
bun run --filter frontend generate-client
bun run lint
