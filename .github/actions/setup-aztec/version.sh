# shellcheck shell=bash
# Sourced by setup-aztec's scripts and steps. The version becomes a path segment, so only an exact
# version passes: no range, separator, `..` or newline. A refused value is printed escaped, so it
# cannot start a workflow command.
require_exact_version() {
	if [[ ! "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
		echo "::error::Aztec version $(printf '%q' "$1") is not an exact version" >&2
		exit 1
	fi
}
