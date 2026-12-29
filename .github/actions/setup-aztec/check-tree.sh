#!/usr/bin/env bash
# Refuses an installed tree that lacks a package npm installs on linux x64 with glibc: every lockfile
# entry reachable from the root through dependency, optional and required peer edges, leaving out
# optional entries for another platform, must be installed at its locked version. `npm ci` succeeds
# without an optional package it failed to fetch or unpack, so this runs before a tree is cached and
# on every restored one. With no arguments it checks ~/.aztec/versions/$AZTEC_VERSION against the
# lockfile pinned for that version. Prints the entries it refuses and exits 1.
set -euo pipefail

if [ "$#" -eq 0 ]; then
	here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
	# shellcheck source=SCRIPTDIR/version.sh
	source "$here/version.sh"
	version="${AZTEC_VERSION:?AZTEC_VERSION is required}"
	require_exact_version "$version"
	set -- "$here/pins/$version/package-lock.json" "$HOME/.aztec/versions/$version"
fi
lock="${1:?usage: check-tree.sh [<package-lock.json> <prefix>]}"
prefix="${2:?usage: check-tree.sh [<package-lock.json> <prefix>]}"

# npm-install-checks' rule: a `!x` entry excludes x; a list of plain entries must include it.
listed="$(jq -r --arg os linux --arg cpu x64 --arg libc glibc '
	def fits($v; $list): ($list // []) as $l
		| (any($l[]; . == "!" + $v) | not)
		and ([$l[] | select(startswith("!") | not)] as $plain | ($plain | length) == 0 or any($plain[]; . == $v));
	def up: if test("/node_modules/") then sub("/node_modules/(@[^/]+/)?[^/]+$"; "") else "" end;
	.packages as $pk
	# Node resolution: the nearest node_modules/<name> from the dependent outward.
	| def resolve($from; $name):
		(if $from == "" then "node_modules/\($name)" else "\($from)/node_modules/\($name)" end) as $at
		| if $pk[$at] then $at elif $from == "" then empty else resolve($from | up; $name) end;
	def edges($at): $pk[$at] as $e
		| (($e.dependencies // {}) + ($e.optionalDependencies // {})
			+ (if $at == "" then $e.devDependencies // {} else {} end)
			+ (($e.peerDependencies // {}) | with_entries(select(($e.peerDependenciesMeta[.key].optional // false) | not))))
		| keys[] as $name | resolve($at; $name);
	def skipped($at): $pk[$at] as $e
		| ($e.optional // false) and ((fits($os; $e.os) and fits($cpu; $e.cpu) and fits($libc; $e.libc)) | not);
	{seen: {"": true}, queue: [""]}
	| until(.queue | length == 0;
		.queue[0] as $at | .queue |= .[1:]
		| reduce ([edges($at)] | unique[]) as $next (.;
			if .seen[$next] or skipped($next) then . else .seen[$next] = true | .queue += [$next] end))
	| .seen | keys[] | select(. != "") | "\(.)\t\($pk[.].version)"
' "$lock")"
if [ -z "$listed" ]; then
	echo "::error::$lock lists no package to install" >&2
	exit 1
fi
mapfile -t want <<<"$listed"

bad=()
for line in "${want[@]}"; do
	at="${line%%$'\t'*}"
	version="${line#*$'\t'}"
	manifest="$prefix/$at/package.json"
	if [ ! -f "$manifest" ]; then
		bad+=("$at@$version is not installed")
	elif [ "$(jq -r '.version // ""' "$manifest")" != "$version" ]; then
		bad+=("$at is not installed at $version")
	fi
done

if [ "${#bad[@]}" -gt 0 ]; then
	for entry in "${bad[@]}"; do echo "::error::$prefix: $entry" >&2; done
	echo "::error::$prefix is incomplete; a tree restored from the cache needs its entry deleted" >&2
	exit 1
fi
echo "$prefix: all ${#want[@]} packages of $lock for linux x64 are installed at their locked versions"
