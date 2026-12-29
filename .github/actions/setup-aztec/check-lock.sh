#!/usr/bin/env bash
# Refuses an npm lockfile whose packages `npm ci` could not check: every entry must be a tarball from
# the npm registry with a sha512 integrity, so `npm ci` fails on any tarball that does not match its
# own. Prints the entries it refuses and exits 1.
set -euo pipefail

lock="${1:?usage: check-lock.sh <package-lock.json>}"

bad="$(jq -r '
	if .lockfileVersion != 3 or (.packages | type) != "object" then "(not a v3 lockfile with packages)"
	else
		.packages | to_entries[] | select(.key != "")
		| select(
			.value.link == true
			or ((.value.resolved // "") | startswith("https://registry.npmjs.org/") | not)
			or ((.value.integrity // "") | test("^sha512-[A-Za-z0-9+/]{86}==$") | not)
		)
		| .key
	end
' "$lock")"

if [ -n "$bad" ]; then
	while IFS= read -r entry; do
		echo "::error::$lock: $entry is not a registry tarball with a sha512 integrity" >&2
	done <<<"$bad"
	exit 1
fi
echo "$lock: every package is a registry tarball with a sha512 integrity"
