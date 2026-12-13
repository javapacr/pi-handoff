#!/usr/bin/env bash
# Run the smoke suite and require every named guard check to pass.
# Usage: bash scripts/guard-check.sh KEY...
# A KEY matches the check named "[guard-KEY] ...".
set -u

if [ "$#" -eq 0 ]; then
	echo "guard-check: no keys"
	exit 1
fi

cd "$(dirname "$0")/.." || exit 1

# A private TMPDIR: smoke's zero-write checks snapshot tmpdir() and flake when
# another repo writes to the shared one.
tmp="$(mktemp -d "${TMPDIR:-/tmp}/guard-check.XXXXXX")" || {
	echo "guard-check: cannot create a private TMPDIR"
	exit 1
}
trap 'rm -rf "$tmp"' EXIT
output="$(TMPDIR="$tmp" npm test 2>&1)"
suite_status=$?

status=0
for key in "$@"; do
	if printf '%s\n' "$output" | grep -qF -- "FAIL  [guard-$key]"; then
		printf '%s\n' "$output" | grep -F -- "FAIL  [guard-$key]"
		status=1
	elif ! printf '%s\n' "$output" | grep -q -- "^  ok  \[guard-$key\]"; then
		echo "guard-check: no test matched $key"
		status=1
	fi
done

if [ "$status" -ne 0 ]; then
	exit 1
fi
if [ "$suite_status" -ne 0 ]; then
	echo "guard-check: npm test exited $suite_status"
	exit 1
fi
echo "guard-check: ok $*"
