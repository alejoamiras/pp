#!/usr/bin/env bash
# Installs the Aztec toolchain at $AZTEC_VERSION into ~/.aztec/versions/<version> from the pins under
# pins/<version>/: Noir's and Foundry's release archives, each checked against its SHA-256 before it is
# unpacked, and the npm packages from a lockfile in which every entry carries an integrity (`npm ci`
# fails on a tarball that does not match its own), with install scripts only for the packages
# toolchain.json names. It never runs the upstream installer, noirup or foundryup. It writes the same
# layout as the upstream installer: native tools in internal-bin, `aztec-<tool>` links and the
# `aztec` wrapper in bin.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/version.sh
source "$here/version.sh"
version="${AZTEC_VERSION:?AZTEC_VERSION is required}"
require_exact_version "$version"
pins="$here/pins/$version"
manifest="$pins/toolchain.json"

fail() {
	echo "::error::$1" >&2
	exit 1
}

[ -f "$manifest" ] || fail "no pinned toolchain for Aztec $version under .github/actions/setup-aztec/pins/; see UPDATE.md"
[ "$(jq -r .version "$manifest")" = "$version" ] || fail "$manifest pins another version than $version"
if [ "${RUNNER_OS:-}" != Linux ] || [ "${RUNNER_ARCH:-}" != X64 ]; then
	fail "setup-aztec pins linux x86_64 archives; this runner is ${RUNNER_OS:-unknown}/${RUNNER_ARCH:-unknown}"
fi

# Refused before anything is fetched.
bash "$here/check-lock.sh" "$pins/package-lock.json"

node_min="$(jq -r .node "$manifest")"
node_have="$(node --version)"
node_have="${node_have#v}"
if [ "$(printf '%s\n%s\n' "$node_min" "$node_have" | sort -V | head -n1)" != "$node_min" ]; then
	fail "Aztec $version needs Node.js $node_min or newer; this runner has $node_have"
fi

root="$HOME/.aztec/versions/$version"
bin="$root/bin"
internal="$root/internal-bin"
rm -rf "$root"
mkdir -p "$bin" "$internal"
work="$(mktemp -d "$RUNNER_TEMP/setup-aztec.XXXXXX")"

while IFS=$'\t' read -r name url sha256 members; do
	archive="$work/$name.tar.gz"
	# -q first: a runner's curlrc must not change how the archive is fetched.
	curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
		--retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 20 --max-time 600 \
		--output "$archive" "$url"
	echo "$sha256  $archive" | sha256sum --check --strict --quiet -
	read -r -a files <<<"$members"
	tar -xzf "$archive" -C "$internal" "${files[@]}"
	rm -f "$archive"
	echo "$name: checked $url"
done < <(jq -r '.archives[] | [.name, .url, .sha256, (.members | join(" "))] | @tsv' "$manifest")

for tool in forge cast anvil chisel nargo noir-profiler; do
	[ -x "$internal/$tool" ] || fail "the pinned archives hold no executable $tool"
	ln -sfn "../internal-bin/$tool" "$bin/aztec-$tool"
done

cp "$pins/package.json" "$pins/package-lock.json" "$root/"
# No user or global npmrc reaches npm: neither can move the registry or turn scripts on or off.
npmrc="$work/npmrc"
: >"$npmrc"
npm ci --prefix "$root" --userconfig "$npmrc" --globalconfig /dev/null --ignore-scripts --no-audit --no-fund

# Install scripts run only for the packages toolchain.json names. Their native builds compile from
# their checked tarballs against the headers of the Node.js already installed, so nothing is fetched.
mapfile -t scripted < <(jq -r '.scripts[]' "$manifest")
if [ "${#scripted[@]}" -gt 0 ]; then
	nodedir="$(dirname "$(dirname "$(command -v node)")")"
	[ -f "$nodedir/include/node/node.h" ] || fail "no Node.js headers under $nodedir/include/node to build ${scripted[*]} against"
	npm_config_nodedir="$nodedir" npm rebuild --prefix "$root" --userconfig "$npmrc" --globalconfig /dev/null "${scripted[@]}"
fi

# The upstream installer's links: every @aztec-labs or @aztec-foundation bin under an aztec- name, so
# none shadows a tool of the same bare name; `aztec` itself is the wrapper below.
for link in "$root/node_modules/.bin"/*; do
	[ -L "$link" ] || continue
	target="$(readlink "$link")"
	[[ "$target" == ../@aztec-labs/* || "$target" == ../@aztec-foundation/* ]] || continue
	name="$(basename "$link")"
	[ "$name" = aztec ] && continue
	[[ "$name" == aztec-* ]] || name="aztec-$name"
	ln -sfn "../node_modules/.bin/$(basename "$link")" "$bin/$name"
done

# The upstream wrapper: the aztec workflow calls nargo, anvil and forge by bare name.
cat >"$bin/aztec" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
self_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$self_dir/../internal-bin:$PATH"
exec "$self_dir/../node_modules/.bin/aztec" "$@"
EOF
chmod +x "$bin/aztec"

rm -rf "$work"
echo "Aztec $version from checked archives and the committed lockfile: $root"
