#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
clients=(frontend/src/client mobile/src/client)

bash scripts/generate-client.sh

untracked=$(git ls-files --others --exclude-standard -- "${clients[@]}")
if ! git diff --quiet -- "${clients[@]}" || [ -n "$untracked" ]; then
	git status --short -- "${clients[@]}"
	echo "Generated clients are stale. Run scripts/generate-client.sh and commit the result." >&2
	exit 1
fi
echo "Generated clients match the backend OpenAPI schema."
