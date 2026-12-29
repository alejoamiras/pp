#!/usr/bin/env bash
# Writes contracts/bridge/evm/halmos-requirements.txt: halmos at halmos.version and every package it
# needs, each with the SHA-256 of every file PyPI holds for that version, resolved from wheels for
# CPython 3.12 on linux x86_64 published at least seven days ago. CI installs from it with
# --require-hashes, so a file that differs from the committed hashes stops the job. Needs uv.
set -euo pipefail

evm="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../contracts/bridge/evm" && pwd)"
# GNU date, then BSD date.
cutoff="$(date -u -d '7 days ago' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-7d +%Y-%m-%dT%H:%M:%SZ)"

echo "halmos==$(cat "$evm/halmos.version")" | uv pip compile - --generate-hashes --only-binary :all: \
	--python-version 3.12 --python-platform x86_64-manylinux_2_28 --exclude-newer "$cutoff" \
	--no-header --quiet -o "$evm/halmos-requirements.txt"
echo "wrote contracts/bridge/evm/halmos-requirements.txt from releases before $cutoff"
