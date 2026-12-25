#!/usr/bin/env bash
set -euo pipefail

ruff check app tests
FASTAPI_ENV=development pytest -n auto -p no:cacheprovider \
	--cov --cov-context=test --cov-report=term --cov-fail-under=90 \
	--junitxml="${JUNIT_XML:-/tmp/junit.xml}" \
	tests "$@"
