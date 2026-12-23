#!/usr/bin/env bash
# Static migration and API contract checks, run by `./verify migrations`.
# Prints one "ok" or "FAIL" line per check. Exit 2 if squawk or oasdiff is missing.
# See docs/rfcs/0001/a-backend-and-data.md#changing-an-existing-resource
set -uo pipefail

cd "$(dirname "$0")/.."
root=$(cd .. && pwd)
baseline=$(python -c "import sys; sys.path.insert(0, 'scripts'); import migration_lint; print(migration_lint.lint_baseline())")
snapshot="$root/ops/verify/contracts/openapi.json"
status=0

for tool in squawk oasdiff; do
	if ! command -v "$tool" >/dev/null 2>&1; then
		echo "SETUP $tool is missing from PATH" >&2
		exit 2
	fi
done

emit() { # name, exit code, output
	if [ "$2" -eq 0 ]; then
		echo "ok   $1"
	else
		status=1
		echo "FAIL $1"
		echo "$3" | grep -v '^\s*$' | head -20 | sed 's/^/     /'
	fi
}

out=$(python scripts/migration_lint.py 2>&1)
emit "contract-marker and extension lint" $? "$out"

sql=$(mktemp)
range="${baseline:+$baseline:}head"
if alembic upgrade "$range" --sql >"$sql" 2>/dev/null; then
	out=$(squawk --pg-version=18.0 --reporter=gcc "$sql" 2>&1)
	emit "squawk (Postgres 18) on migrations after $baseline" $? "$out"
else
	emit "squawk (Postgres 18) on migrations after $baseline" 1 "alembic upgrade $baseline:head --sql failed"
fi
rm -f "$sql"

current=$(mktemp)
if python -c "import app.main, json; print(json.dumps(app.main.app.openapi(), indent=2, sort_keys=True))" >"$current" 2>/dev/null; then
	out=$(oasdiff breaking "$snapshot" "$current" --fail-on ERR 2>&1)
	emit "oasdiff breaking against ops/verify/contracts/openapi.json" $? "$out"
else
	emit "oasdiff breaking against ops/verify/contracts/openapi.json" 1 "could not generate the current OpenAPI spec"
fi
rm -f "$current"

exit "$status"
