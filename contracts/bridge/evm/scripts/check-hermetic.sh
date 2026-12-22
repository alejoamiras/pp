#!/usr/bin/env bash
# CI's hermetic run: every test under test/ but the fork runner's contract (packages/sepolia-fork runs
# test/PortalFork.t.sol:PortalForkTest against an RPC) and the invariant campaigns (check-invariant.sh runs those).
# Forge exits 0 on an empty match and on a skipped test, so the tests forge lists under these filters must be some,
# all passed and none skipped, and the filters must drop exactly the fork runner's contract. The gate holds the run to
# what forge lists: an edit that takes a test out of that list (deleted, renamed, made internal, its contract made
# abstract) shows only in the diff's review. Needs lib/, remappings.txt, jq and the pinned Foundry on PATH (see the
# README).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=SCRIPTDIR/forge-ran.sh
source scripts/forge-ran.sh

fork='test/PortalFork.t.sol: PortalForkTest'
filters=(--no-match-contract '^PortalForkTest$' --no-match-test '^invariant_')
mkdir -p out
log=$(mktemp out/forge-hermetic.XXXXXX)
trap 'rm -f "$log"' EXIT
forge test "${filters[@]}" | tee "$log"

kept=$(forge test --list --json "${filters[@]}")
every=$(forge test --list --json --no-match-test '^invariant_')
listed=$(jq '[.[][] | length] | add // 0' <<<"$kept")
got=$(grep -oE '[0-9]+ tests passed, 0 failed, 0 skipped \([0-9]+ total tests\)' "$log" | tail -1 | grep -oE '^[0-9]+' || true)
dropped=$(jq -rn --argjson every "$every" --argjson kept "$kept" '$every | to_entries[] | .key as $file | .value | keys[]
	| . as $contract | select($kept[$file] // {} | has($contract) | not) | "\($file): \($contract)"')

fail=0
if [ "$listed" -eq 0 ] || [ "${got:-0}" != "$listed" ]; then
	echo "::error::want all ${listed} listed tests to pass, none failed or skipped, and some listed; forge: $(grep -oE '[0-9]+ tests passed.*' "$log" | tail -1 || true)"
	fail=1
fi
if [ "$dropped" != "$fork" ]; then
	echo "::error::the filters must drop exactly ${fork}; they drop:"$'\n'"${dropped:-nothing}"
	fail=1
fi
exit "$fail"
