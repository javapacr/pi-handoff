#!/usr/bin/env bash
# Require every TERM to appear in README.md (case-insensitive, fixed string).
# Usage: bash scripts/readme-has.sh TERM...
set -u

cd "$(dirname "$0")/.." || exit 1

status=0
for term in "$@"; do
	if ! grep -qiF -- "$term" README.md; then
		echo "readme-has: missing $term"
		status=1
	fi
done

if [ "$status" -ne 0 ]; then
	exit 1
fi
echo "readme-has: ok"
