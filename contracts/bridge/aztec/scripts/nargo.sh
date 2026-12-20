#!/usr/bin/env bash
# Runs the pinned aztec-nargo in a crate directory: scripts/nargo.sh <crate-dir> <nargo args...>
# The crates pin one aztec-nr tag (contracts/crates.json); the default toolchain on PATH may differ and fails
# with a flood of macro errors, so every local invocation goes through this wrapper.
set -euo pipefail
top="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
NARGO="$(bun "$top/packages/run-isolation/src/aztec-toolchain-cli.ts" bin/aztec-nargo)/bin/aztec-nargo"
crate="$1"; shift
cd "$crate"
exec "$NARGO" "$@"
