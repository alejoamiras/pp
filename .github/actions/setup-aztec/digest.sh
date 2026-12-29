#!/usr/bin/env bash
# Prints `digest=<hex>`, the digest setup-aztec caches an install under: of its install scripts and of every pin of
# $AZTEC_VERSION, so a change to any of them installs afresh. Fails when the version has no pins.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
version="${AZTEC_VERSION:?AZTEC_VERSION is required}"
if [ ! -f "$here/pins/$version/toolchain.json" ]; then
	echo "::error::no pinned toolchain for Aztec $version under .github/actions/setup-aztec/pins/; see UPDATE.md" >&2
	exit 1
fi
cd "$here"
digest="$(sha256sum install.sh check-lock.sh digest.sh "pins/$version"/* | sha256sum | cut -d' ' -f1)"
echo "digest=$digest"
