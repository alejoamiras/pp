#!/usr/bin/env bash
# Class-update lock: the hub, token and ASP registry constructors raise their instance's update delay to
# about ten years (`asp_registry/src/update_lock.nr`), and no contract here may schedule a class update.
# Only an instance can schedule its own update, through the protocol's instance registry, so no non-test
# source names that registry, its address or its interface crate, or spells an `update` or
# `set_update_delay` selector, except `lock_class_updates`'s one `set_update_delay(UPDATE_DELAY)` call and
# its two imports.
#
# A static tripwire beside the TXE lock tests, which read only the delay. Comments are removed (string
# literals kept, so a `//` inside one hides nothing) and whitespace is normalized before the scan. Every
# `.nr` file outside `target/` and `node_modules/` counts, except a crate's `src/test/` files and a
# `src/test.nr`. An empty source list, or an allowed statement missing or present twice, fails.
# `--self-test` replays crafted sources, each of which must fail, and two that must pass.
#
# Usage: check-no-class-update.sh [--self-test | <bridge aztec dir>]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ALLOWED_FILE=asp_registry/src/update_lock.nr

# Prints one `CLASS-UPDATE:` line per violation under <dir>; exits 1 if there is any.
scan() {
	local dir=$1 files=()
	[ -d "$dir" ] || { echo "CLASS-UPDATE: $dir is not a directory" >&2; return 1; }
	mapfile -t files < <(cd "$dir" && find . -name '*.nr' -type f -not -path '*/target/*' -not -path '*/node_modules/*' \
		-not -path '*/src/test/*' -not -path '*/src/test.nr' | sed 's|^\./||' | LC_ALL=C sort)
	[ ${#files[@]} -gt 0 ] || { echo "CLASS-UPDATE: no non-test Noir source under $dir" >&2; return 1; }
	(cd "$dir" && ALLOWED_FILE="$ALLOWED_FILE" perl -e '
		use strict; use warnings;
		sub normal {
			my ($s) = @_;
			$s =~ s{(r(\#*)".*?"\2)|("(?:[^"\\]|\\.)*")|(//[^\n]*)|(/\*.*?\*/)}{defined $1 ? $1 : defined $3 ? $3 : " "}gse;
			$s =~ s/\s+/ /g;
			$s =~ s/ ?([(){}\[\],.;:<>]) ?/$1/g;
			return $s;
		}
		my @allowed = map { normal($_) } (
			"use contract_instance_registry_interface::ContractInstanceRegistry;",
			"constants::{CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,",
			"ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS).set_update_delay(UPDATE_DELAY).call(context,);",
		);
		my @kept = ("", "constants::{", "");
		my $bad = 0;
		my $seen_allowed = 0;
		for my $f (@ARGV) {
			open(my $fh, "<", $f) or die "CLASS-UPDATE: cannot read $f\n";
			my $s = normal(do { local $/; <$fh> });
			close $fh;
			if ($f eq $ENV{ALLOWED_FILE}) {
				$seen_allowed = 1;
				for my $i (0 .. $#allowed) {
					my $n = () = $s =~ /\Q$allowed[$i]\E/g;
					if ($n != 1) {
						print STDERR "CLASS-UPDATE: $f: the allowed text \"$allowed[$i]\" occurs $n times, not once\n";
						$bad = 1;
					}
					$s =~ s/\Q$allowed[$i]\E/$kept[$i]/;
				}
			}
			while ($s =~ /\b(ContractInstanceRegistry|CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS|contract_instance_registry_interface)\b/g) {
				print STDERR "CLASS-UPDATE: $f: names $1\n";
				$bad = 1;
			}
			while ($s =~ /"\s*((?:set_)?update(?:_delay)?)\s*\(/g) {
				print STDERR "CLASS-UPDATE: $f: spells the selector $1(\n";
				$bad = 1;
			}
		}
		if (!$seen_allowed) {
			print STDERR "CLASS-UPDATE: $ENV{ALLOWED_FILE} is not among the sources scanned\n";
			$bad = 1;
		}
		exit $bad;
	' -- "${files[@]}")
}

# Each case: a copy of the real allowed file plus one change; must fail (or pass) with its own reason.
self_test() {
	local tmp fails=0
	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' RETURN
	local real="$here/$ALLOWED_FILE"
	[ -f "$real" ] || { echo "CLASS-UPDATE self-test: $real is missing" >&2; return 1; }

	# case_ <name> <pass|fail> <reason, or -> [<file> <content>]...; the content `-` deletes the file.
	case_() {
		local name=$1 expect=$2 reason=$3 d out
		shift 3
		d="$tmp/$name"
		mkdir -p "$d/asp_registry/src" "$d/hub/src/test"
		cp "$real" "$d/$ALLOWED_FILE"
		printf 'contract Hub {}\n' >"$d/hub/src/main.nr"
		while [ $# -gt 0 ]; do
			if [ "$2" = - ]; then
				rm -f "$d/$1"
			else
				mkdir -p "$(dirname "$d/$1")"
				printf '%s\n' "$2" >"$d/$1"
			fi
			shift 2
		done
		if out=$(scan "$d" 2>&1); then
			[ "$expect" = pass ] || { echo "✖ self-test $name: the scan passed" >&2; fails=1; return; }
		else
			[ "$expect" = fail ] || { echo "✖ self-test $name: the scan failed: $out" >&2; fails=1; return; }
			grep -qF -- "$reason" <<<"$out" || { echo "✖ self-test $name: failed for another reason: $out" >&2; fails=1; return; }
		fi
		echo "✔ self-test $name"
	}

	case_ clean pass -
	case_ comment_and_test_only pass - \
		hub/src/main.nr $'// ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS).update(next)\n/* "update((Field))" */\ncontract Hub {}' \
		hub/src/test/lock.nr 'use aztec::protocol::constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS;'
	case_ update_call fail 'hub/src/main.nr: names ContractInstanceRegistry' \
		hub/src/main.nr $'use contract_instance_registry_interface::ContractInstanceRegistry;\nfn f(context: PublicContext, next: ContractClassId) {\n    ContractInstanceRegistry::at(\n        CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,\n    ).update(next).call(context);\n}'
	case_ aliased_import fail 'names contract_instance_registry_interface' \
		hub/src/main.nr 'use contract_instance_registry_interface::ContractInstanceRegistry as Registry;'
	case_ address_only fail 'names CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS' \
		hub/src/main.nr 'use aztec::protocol::constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS as A;'
	case_ selector_string fail 'spells the selector update(' \
		hub/src/main.nr 'global S: FunctionSelector = comptime { FunctionSelector::from_signature("update((Field))") };'
	case_ raw_selector_string fail 'spells the selector set_update_delay(' \
		hub/src/main.nr 'global S: FunctionSelector = comptime { FunctionSelector::from_signature(r#"set_update_delay(u64)"#) };'
	case_ code_after_string_slashes fail 'names ContractInstanceRegistry' \
		hub/src/main.nr 'global P: str<4> = "a//b"; global R: Field = ContractInstanceRegistry::at(0);'
	case_ inline_test_module fail 'names ContractInstanceRegistry' \
		hub/src/note.nr $'mod test {\n    use contract_instance_registry_interface::ContractInstanceRegistry;\n}'
	case_ second_delay_call fail 'occurs 2 times' \
		"$ALLOWED_FILE" "$(cat "$real")
pub fn unlock(context: PublicContext) {
    ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS).set_update_delay(UPDATE_DELAY).call(context,);
}"
	case_ other_delay fail 'occurs 0 times' \
		"$ALLOWED_FILE" "$(sed 's/set_update_delay(UPDATE_DELAY)/set_update_delay(600)/' "$real")"
	case_ allowed_file_moved fail 'is not among the sources scanned' "$ALLOWED_FILE" - asp_registry/src/lock.nr "$(cat "$real")"
	mkdir -p "$tmp/empty/hub/src/test"
	printf 'fn t() {}\n' >"$tmp/empty/hub/src/test/only.nr"
	if out=$(scan "$tmp/empty" 2>&1) || ! grep -qF 'no non-test Noir source' <<<"$out"; then
		echo "✖ self-test empty: $out" >&2
		fails=1
	else
		echo "✔ self-test empty"
	fi
	[ "$fails" = 0 ] && echo "✅ check-no-class-update self-test" || return 1
}

case "${1:-}" in
	--self-test) self_test ;;
	"") scan "$here" && echo "✅ no contract under $(basename "$here") schedules a class update" ;;
	*) scan "$1" && echo "✅ no contract under $1 schedules a class update" ;;
esac
