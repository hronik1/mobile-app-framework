#!/usr/bin/env bash
# Static migration and API contract checks. `./verify migrations` runs this
# inside the backend container, with squawk and oasdiff on PATH.
# See docs/rfcs/0001/a-backend-and-data.md#changing-an-existing-resource
set -uo pipefail

cd "$(dirname "$0")/.."
root=$(cd .. && pwd)
baseline=$(python -c "import sys; sys.path.insert(0, 'scripts'); import migration_lint; print(migration_lint.lint_baseline())")
snapshot="$root/ops/verify/contracts/openapi.json"
squawk_version=2.76.0
oasdiff_version=1.46.0
status=0

need() {
	if ! command -v "$1" >/dev/null 2>&1; then
		echo "check $1: missing. Install $1 $2." >&2
		exit 2
	fi
}

echo "== migration lint (contract markers, extensions)"
python scripts/migration_lint.py || status=1

echo "== squawk on migrations after $baseline"
need squawk "$squawk_version"
sql=$(mktemp)
range="${baseline:+$baseline:}head"
if alembic upgrade "$range" --sql >"$sql" 2>/dev/null; then
	squawk --pg-version=18.0 --reporter=gcc "$sql" || status=1
else
	echo "alembic upgrade $baseline:head --sql failed" >&2
	status=1
fi
rm -f "$sql"

echo "== oasdiff breaking against ops/verify/contracts/openapi.json"
need oasdiff "$oasdiff_version"
current=$(mktemp)
if python -c "import app.main, json; print(json.dumps(app.main.app.openapi(), indent=2, sort_keys=True))" >"$current" 2>/dev/null; then
	oasdiff breaking "$snapshot" "$current" --fail-on ERR || status=1
else
	echo "could not generate the current OpenAPI spec" >&2
	status=1
fi
rm -f "$current"

exit "$status"
