#!/usr/bin/env bash
# CI's hermetic run: every test under test/ but those of contracts named like Fork (they need an RPC) and the invariant
# campaigns (check-invariant.sh runs those). Forge exits 0 on an empty match and on a skipped test, and runs no test
# that is internal or private, so: the tests forge lists under these filters must be some, all passed and none
# skipped; every contract the filters drop must sit in a file named like Fork; and no `function test…` may be
# internal or private, read over the whole signature. Needs lib/, remappings.txt, jq, perl and the pinned Foundry on
# PATH (see the README).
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

kept=$(forge test --list --json "${filters[@]}")
every=$(forge test --list --json --no-match-test '^invariant_')
listed=$(jq '[.[][] | length] | add // 0' <<<"$kept")
got=$(grep -oE '[0-9]+ tests passed, 0 failed, 0 skipped \([0-9]+ total tests\)' "$log" | tail -1 | grep -oE '^[0-9]+' || true)
stray=$(jq -rn --argjson every "$every" --argjson kept "$kept" --arg skip "$skip" '$every | to_entries[] | .key as $file
	| .value | keys[] | . as $contract
	| select(($kept[$file] // {} | has($contract) | not) and ($file | split("/") | last | test($skip) | not))
	| "\($file): \(.)"')
hidden=$(find test -name '*.sol' -exec perl -0777 -ne 's#//[^\n]*|/\*.*?\*/##gs;
	while (/\bfunction\s+(test\w*)\s*\([^)]*\)([^{;]*)/g) { my ($name, $rest) = ($1, $2); print "$ARGV: $name\n" if $rest =~ /\b(?:internal|private)\b/ }' {} +)

fail=0
if [ "$listed" -eq 0 ] || [ "${got:-0}" != "$listed" ]; then
	echo "::error::want all ${listed} listed tests to pass, none failed or skipped, and some listed; forge: $(grep -oE '[0-9]+ tests passed.*' "$log" | tail -1 || true)"
	fail=1
fi
if [ -n "$stray" ]; then
	echo "::error::the ${skip} filter drops contracts outside a ${skip} file:"$'\n'"$stray"
	fail=1
fi
if [ -n "$hidden" ]; then
	echo "::error::tests forge never runs, internal or private:"$'\n'"$hidden"
	fail=1
fi
exit "$fail"
