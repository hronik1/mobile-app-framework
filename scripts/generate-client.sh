#! /usr/bin/env bash

set -e
set -x

[ -f .env ] || cp .env.example .env

cd backend
FASTAPI_ENV=development uv run python -c "import app.main; import json; print(json.dumps(app.main.app.openapi()))" > ../openapi.json
cd ..
mv openapi.json frontend/
cp frontend/openapi.json mobile/openapi.json
bun run --filter frontend generate-client
bun run --cwd mobile generate-client
bun run lint
