#!/usr/bin/env bash
# Lint and test the backend. `./verify backend` runs this inside the backend container.
set -euo pipefail

ruff check app tests
# The private routes that tests use exist only in development.
FASTAPI_ENV=development pytest -n auto -p no:cacheprovider \
	--cov --cov-context=test --cov-report=term --cov-fail-under=90 \
	--junitxml="${JUNIT_XML:-/tmp/junit.xml}" \
	tests "$@"
