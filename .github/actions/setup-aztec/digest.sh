#!/usr/bin/env bash
# Prints `digest=<hex>`, the digest setup-aztec caches an install under: of the action's own files, of
# every pin of $AZTEC_VERSION and of the ABI of the Node.js that builds the native modules, so a
# change to any of them installs afresh. Fails when the version has no pins.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/version.sh
source "$here/version.sh"
version="${AZTEC_VERSION:?AZTEC_VERSION is required}"
require_exact_version "$version"
if [ ! -f "$here/pins/$version/toolchain.json" ]; then
	echo "::error::no pinned toolchain for Aztec $version under .github/actions/setup-aztec/pins/; see UPDATE.md" >&2
	exit 1
fi
abi="$(node -p process.versions.modules)"
cd "$here"
digest="$({ sha256sum action.yml ./*.sh "pins/$version"/*; echo "node-abi $abi"; } | sha256sum | cut -d' ' -f1)"
echo "digest=$digest"
