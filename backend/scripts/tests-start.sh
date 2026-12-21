#! /usr/bin/env bash
set -e
set -x

# Temporary until the Test Backend workflow is removed: it passes a coverage
# title ("Coverage for <sha>"), which the new test.sh would hand to pytest as a
# path. Drop a leading non-option argument and forward the rest.
if [ "$#" -gt 0 ] && [ "${1#-}" = "$1" ]; then
  shift
fi
bash scripts/test.sh "$@"
