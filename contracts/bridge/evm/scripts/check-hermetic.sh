#!/usr/bin/env bash
# CI's hermetic run: every test under test/ but the fork contracts' (they need an RPC) and the invariant campaigns
# (check-invariant.sh runs those). Forge exits 0 on an empty match and on a skipped test, so forge's passed count must
# equal the `function test...` declared outside the fork file, none skipped. Needs lib/, remappings.txt and the
# pinned Foundry on PATH (see the README).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=SCRIPTDIR/forge-ran.sh
source scripts/forge-ran.sh

mkdir -p out
log=$(mktemp out/forge-hermetic.XXXXXX)
trap 'rm -f "$log"' EXIT
forge test --no-match-contract Fork --no-match-test '^invariant_' | tee "$log"
require_ran "$log" test 'PortalFork.t.sol'
