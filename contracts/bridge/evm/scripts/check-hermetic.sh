#!/usr/bin/env bash
# CI's hermetic run: every test under test/ but those of contracts named like Fork (they need an RPC) and the invariant
# campaigns (check-invariant.sh runs those). Forge exits 0 on an empty match and on a skipped test, so its passed count
# must equal the tests it lists under the same filters, none failed or skipped, and that list may not be shorter than
# the `function test…` declared in the contracts the filter keeps (an inherited test is listed once per contract).
# Needs lib/, remappings.txt and the pinned Foundry on PATH (see the README).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=SCRIPTDIR/forge-ran.sh
source scripts/forge-ran.sh

skip=Fork
filters=(--no-match-contract "$skip" --no-match-test '^invariant_')
mkdir -p out
log=$(mktemp out/forge-hermetic.XXXXXX)
trap 'rm -f "$log"' EXIT
forge test "${filters[@]}" | tee "$log"
listed=$(forge test --list --json "${filters[@]}" | jq '[.[][] | length] | add // 0')
declared=$(find test -name '*.sol' -exec awk -v skip="$skip" '
	FNR == 1 { name = "" }
	match($0, /^[[:space:]]*(abstract[[:space:]]+)?contract[[:space:]]+[A-Za-z0-9_]+/) {
		name = $0; sub(/^[[:space:]]*(abstract[[:space:]]+)?contract[[:space:]]+/, "", name); sub(/[^A-Za-z0-9_].*/, "", name)
	}
	/function[[:space:]]+test[A-Za-z0-9_]*/ && name !~ skip { n++ }
	END { print n + 0 }' {} + | awk '{ s += $1 } END { print s + 0 }')
got=$(grep -oE '[0-9]+ tests passed, 0 failed, 0 skipped \([0-9]+ total tests\)' "$log" | tail -1 | grep -oE '^[0-9]+' || true)
if [ "${got:-0}" != "$listed" ] || [ "$listed" -lt "$declared" ]; then
	echo "::error::want all ${listed} listed tests, at least the ${declared} declared outside contracts named like ${skip}, to pass with none failed or skipped; forge: $(grep -oE '[0-9]+ tests passed.*' "$log" | tail -1 || true)"
	exit 1
fi
