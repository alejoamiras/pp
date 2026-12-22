#!/usr/bin/env bash
# CI's hermetic run: every test under test/ but the fork runner's contract (packages/sepolia-fork runs
# test/PortalFork.t.sol:PortalForkTest against an RPC) and the invariant campaigns (check-invariant.sh runs those).
# Forge exits 0 on an empty match and on a skipped test, so the tests that forge's JSON results show passed must be
# exactly the tests it lists under these filters, as many as `listed_want`, and the filters must drop exactly the fork
# runner's contract. A change that adds or removes a test updates `listed_want`, so a test that leaves the list any other
# way (renamed off its prefix, made internal, its contract made abstract) turns the gate red. Needs lib/,
# remappings.txt, jq and the pinned Foundry on PATH (see the README).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=SCRIPTDIR/forge-ran.sh
source scripts/forge-ran.sh

fork='test/PortalFork.t.sol: PortalForkTest'
listed_want=167
filters=(--no-match-contract '^PortalForkTest$' --no-match-test '^invariant_')
# The readable run, for the log; its exit code counts, and so does the JSON run's below.
forge test "${filters[@]}"

kept=$(forge test --list --json "${filters[@]}")
every=$(forge test --list --json --no-match-test '^invariant_')
results=$(forge test --json "${filters[@]}")
for json in "$kept" "$every" "$results"; do
	jq -e 'type == "object"' >/dev/null <<<"$json" || { echo "::error::forge printed something other than a JSON object"; exit 1; }
done
# Each as `file:Contract.test`: the reported tests must be exactly the listed ones, and every status "Success".
listed=$(jq -r 'to_entries[] | .key as $f | .value | to_entries[] | .key as $c | .value[] | "\($f):\($c).\(.)"' <<<"$kept" | LC_ALL=C sort)
reported=$(jq -r 'to_entries[] | .key as $k | .value.test_results | to_entries[] | "\($k).\(.key | sub("\\(.*"; ""))"' <<<"$results" | LC_ALL=C sort)
unpassed=$(jq -r 'to_entries[] | .key as $k | .value.test_results | to_entries[] | select(.value.status != "Success")
	| "\($k).\(.key | sub("\\(.*"; "")): \(.value.status)"' <<<"$results")
dropped=$(jq -rn --argjson every "$every" --argjson kept "$kept" '$every | to_entries[] | .key as $file | .value | keys[]
	| . as $contract | select($kept[$file] // {} | has($contract) | not) | "\($file): \($contract)"')

fail=0
# awk rather than grep -c, which exits 1 on no match: a counter that fails stops the script rather than read as a count.
count=$(awk 'NF { n++ } END { print n + 0 }' <<<"$listed")
if [ -n "$listed" ] && [ "$count" -ne "$listed_want" ]; then
	echo "::error::forge lists $count tests under these filters, want $listed_want: the change that adds or removes a test updates listed_want in this script"
	fail=1
fi
if [ -z "$listed" ]; then
	echo "::error::forge lists no test under these filters"
	fail=1
elif [ "$listed" != "$reported" ]; then
	echo "::error::want forge's results to be exactly its listed tests; listed but not reported (<), reported but not listed (>):"
	diff <(printf '%s\n' "$listed") <(printf '%s\n' "$reported") | grep -E '^[<>]' || true
	fail=1
fi
if [ -n "$unpassed" ]; then
	echo "::error::want every result to be Success:"$'\n'"$unpassed"
	fail=1
fi
if [ "$dropped" != "$fork" ]; then
	echo "::error::the filters must drop exactly ${fork}; they drop:"$'\n'"${dropped:-nothing}"
	fail=1
fi
exit "$fail"
