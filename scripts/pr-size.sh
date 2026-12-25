#!/usr/bin/env bash
set -euo pipefail

base=${1:?usage: scripts/pr-size.sh <base> <head> [labels]}
head=${2:?usage: scripts/pr-size.sh <base> <head> [labels]}
labels=${3:-}

target_lines=400 target_files=10
hard_lines=800 hard_files=20
escape_label=needs-human-review

merge_base=$(git merge-base "$base" "$head")
lines=0 files=0 skipped=0

while IFS=$'\t' read -r -d '' added _deleted path; do
	if [ -z "$path" ]; then
		IFS= read -r -d '' _old
		IFS= read -r -d '' path
	fi
	if [ "$(git check-attr linguist-generated -- "$path" | sed 's/.*: //')" = true ]; then
		skipped=$((skipped + 1))
		continue
	fi
	[ "$added" = "-" ] && added=0
	[ "$added" -eq 0 ] && continue
	lines=$((lines + added))
	files=$((files + 1))
done < <(git diff --numstat -M -z --diff-filter=d "$merge_base" "$head")

summary="${lines} non-generated added/modified lines in ${files} files (target ${target_lines}/${target_files}, hard cap ${hard_lines}/${hard_files}; ${skipped} generated files skipped)"
echo "$summary"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
	echo "PR size: $summary" >> "$GITHUB_STEP_SUMMARY"
fi

if [ "$lines" -le "$hard_lines" ] && [ "$files" -le "$hard_files" ]; then
	if [ "$lines" -gt "$target_lines" ] || [ "$files" -gt "$target_files" ]; then
		echo "::warning::PR is over the target size but under the hard cap."
	fi
	echo "PR size check passed."
	exit 0
fi

if [[ ",${labels// /}," == *",${escape_label},"* ]]; then
	echo "PR is over the hard cap, but the ${escape_label} label sends it to a maintainer. Passing."
	exit 0
fi

echo "::error::PR is over the hard cap. Split it, or add the ${escape_label} label if it cannot be split."
exit 1
