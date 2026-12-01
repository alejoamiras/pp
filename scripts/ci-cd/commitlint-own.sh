#!/usr/bin/env bash
# Lints the commits a pull request brings: reachable from its head and from none of the excluded
# refs (its base, and main). A sync of main into an integration branch then lints only its merge
# commits, since main's history is out of that PR's hands; a PR to main lints what it always did.
#
#   commitlint-own.sh <head> <excluded-ref>...
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
head="${1:?usage: commitlint-own.sh <head> <excluded-ref>...}"
shift
[ "$#" -gt 0 ] || { echo "commitlint-own.sh: name at least the base to exclude" >&2; exit 2; }
excluded=()
for ref in "$@"; do excluded+=("^$ref"); done

# A failed rev-list (an unknown ref) fails here rather than reading as an empty range.
list="$(git rev-list --reverse "$head" "${excluded[@]}")"
[ -n "$list" ] || { echo "no commits of its own to lint"; exit 0; }

# These commits' bodies were written by GitHub, which lists each squashed commit as "* <subject>": a
# subject at the header limit then overruns the body's. Their headers are still linted, and the list
# is unused once they are reachable from main. COMMITLINT_LANDED replaces it for tests.
# grep's 1 is an empty list; its 2, a missing or unreadable file, fails the run.
landed="$(grep -Eo '^[0-9a-f]{40}' "${COMMITLINT_LANDED:-$root/scripts/ci-cd/commitlint-landed.txt}")" || [ "$?" -eq 1 ]

failed=0
while IFS= read -r sha; do
	echo "--- $(git log -1 --format='%h %s' "$sha")"
	if grep -qx "$sha" <<< "$landed"; then
		echo "header only: GitHub wrote this commit's body"
		git log -1 --format=%s "$sha" | "$root/node_modules/.bin/commitlint" --cwd "$root" || failed=1
	else
		git log -1 --format=%B "$sha" | "$root/node_modules/.bin/commitlint" --cwd "$root" || failed=1
	fi
done <<< "$list"
exit "$failed"
