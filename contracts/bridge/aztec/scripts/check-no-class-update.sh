#!/usr/bin/env bash
# Class-update lock: the hub, token and ASP registry constructors raise their instance's update delay to
# about ten years (`asp_registry/src/update_lock.nr`), and no contract here may schedule a class update.
# Only an instance can schedule its own update, through the protocol's instance registry, so no source
# names that registry, its address or its interface crate, or spells an `update` or `set_update_delay`
# selector, except the texts ALLOWED records, each exactly once in its file: `lock_class_updates`'s one
# `set_update_delay(UPDATE_DELAY)` call with its two imports, and the address the three lock tests read
# the delay at.
#
# A lexical tripwire beside the TXE lock tests, which read only the delay. Each `.nr` file is cleaned by
# noir-clean.sh (comments removed, nested ones included; string literals hex-encoded), then whitespace
# is normalized. Test files count too: Noir compiles a crate's `mod test` with the contract. Only a
# crate's own `target/` and `node_modules/` directories are skipped; a link by either name is not. A
# symbolic link anywhere else, a source list that is empty or could not be read whole, a source that
# could not be read, or an allowed text missing, repeated or in a file not scanned fails.
# `--self-test` replays crafted trees, each of which must fail with its own reason, or pass.
#
# Usage: check-no-class-update.sh [--self-test | <bridge aztec dir>]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=SCRIPTDIR/noir-clean.sh
. "$here/scripts/noir-clean.sh"

# <file>|<text>: one text the file must hold exactly once, and the only place its names may appear.
ALLOWED=(
	'asp_registry/src/update_lock.nr|use contract_instance_registry_interface::ContractInstanceRegistry;'
	'asp_registry/src/update_lock.nr|constants::{CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,'
	'asp_registry/src/update_lock.nr|ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS).set_update_delay(UPDATE_DELAY).call(context,);'
)
for f in asp_registry/src/test/authority.nr labelled_token/src/test/metadata.nr token_bridge_hub/src/test/register.nr; do
	ALLOWED+=("$f|constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS" "$f|public_context_at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,")
done
ALLOWED_FILE=asp_registry/src/update_lock.nr

# Prints one `CLASS-UPDATE:` line per violation under <dir>; returns 1 if there is any.
scan() {
	local dir=$1 links listed f files=() entry allowed=""
	[ -d "$dir" ] || { echo "CLASS-UPDATE: $dir is not a directory" >&2; return 1; }
	# `find` does not descend into a linked directory, while nargo follows it. `-regex`, since `-path`'s
	# `*` also matches a `/`; `-type d`, so a link named target/ or node_modules/ is still found.
	local skip=(-type d -regextype posix-extended -regex '\./[^/]+/(target|node_modules)' -prune -o)
	links=$(cd "$dir" && find . "${skip[@]}" -type l -print) ||
		{ echo "CLASS-UPDATE: could not list every file under $dir" >&2; return 1; }
	[ -z "$links" ] || { echo "CLASS-UPDATE: symbolic link: ${links//$'\n'/, }" >&2; return 1; }
	# NUL-separated through a file, so each step's status is checked and no name is split: a directory
	# `find` cannot read fails the scan instead of shortening the list.
	listed=$(mktemp)
	if ! (cd "$dir" && find . "${skip[@]}" -name '*.nr' -type f -print0) >"$listed" ||
		! LC_ALL=C sort -z -o "$listed" "$listed" || ! mapfile -d '' -t files <"$listed"; then
		rm -f "$listed"
		echo "CLASS-UPDATE: could not list every Noir source under $dir" >&2
		return 1
	fi
	rm -f "$listed"
	files=("${files[@]#./}")
	[ ${#files[@]} -gt 0 ] || { echo "CLASS-UPDATE: no Noir source under $dir" >&2; return 1; }
	for entry in "${ALLOWED[@]}"; do
		allowed+="${entry%%|*}"$'\t'"$(printf '%s' "${entry#*|}" | clean)"$'\n'
	done
	# `scan` runs where errexit is off (`if`, `&&`), so a source `clean` cannot read must end the loop
	# itself; pipefail then fails the pipeline.
	for f in "${files[@]}"; do
		printf '%s\0' "$f"
		clean <"$dir/$f" || { echo "CLASS-UPDATE: could not read $f" >&2; exit 1; }
		printf '\0'
	done | ALLOWED_TEXTS="$allowed" perl -0 -e '
		use strict; use warnings;
		sub tight { my ($s) = @_; $s =~ s/ ?([(){}\[\],.;:<>]) ?/$1/g; $s }
		my %allow;
		for (split /\n/, $ENV{ALLOWED_TEXTS}) { my ($f, $t) = split /\t/, $_, 2; push @{$allow{$f}}, tight($t) }
		my ($bad, %seen) = (0);
		# Hex of "update(" and "set_update_delay(", as `clean` encodes a string, after any leading blanks.
		my $selector = qr/"x(?:20|09|0a|0d)*(75706461746528|7365745f7570646174655f64656c617928)/;
		while (defined(my $f = <STDIN>)) {
			chop $f;
			my $s = <STDIN>;
			$s = "" unless defined $s;
			chop $s;
			$s = tight($s);
			$seen{$f} = 1;
			for my $t (@{$allow{$f} // []}) {
				my $n = () = $s =~ /\Q$t\E/g;
				if ($n != 1) { print STDERR "CLASS-UPDATE: $f: the allowed text \"$t\" occurs $n times, not once\n"; $bad = 1 }
				$s =~ s/\Q$t\E/ /;
			}
			while ($s =~ /\b(ContractInstanceRegistry|CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS|contract_instance_registry_interface)\b/g) {
				print STDERR "CLASS-UPDATE: $f: names $1\n"; $bad = 1;
			}
			while ($s =~ /$selector/g) {
				my $name = pack("H*", $1);
				print STDERR "CLASS-UPDATE: $f: spells the selector $name\n"; $bad = 1;
			}
		}
		for my $f (sort keys %allow) {
			next if $seen{$f};
			print STDERR "CLASS-UPDATE: $f holds allowed texts but is not among the sources scanned\n"; $bad = 1;
		}
		exit $bad;
	'
}

SELF_TEST_TMP=""
# Each case: a tree of the real allowed files plus changes; must fail with its own reason, or pass.
self_test() {
	local fails=0 rel
	SELF_TEST_TMP=$(mktemp -d)
	trap 'rm -rf "$SELF_TEST_TMP"' EXIT
	for rel in $(printf '%s\n' "${ALLOWED[@]%%|*}" | LC_ALL=C sort -u); do
		[ -f "$here/$rel" ] || { echo "CLASS-UPDATE self-test: $here/$rel is missing" >&2; return 1; }
	done

	# case_ <name> <pass|fail> <reason, or -> [<file> <content>]...; the content `-` deletes the file, and
	# `->target` makes it a symbolic link to target.
	case_() {
		local name=$1 expect=$2 reason=$3 d out rel
		shift 3
		d="$SELF_TEST_TMP/$name"
		for rel in $(printf '%s\n' "${ALLOWED[@]%%|*}" | LC_ALL=C sort -u); do
			mkdir -p "$(dirname "$d/$rel")"
			cp "$here/$rel" "$d/$rel"
		done
		mkdir -p "$d/hub/src"
		printf 'contract Hub {}\n' >"$d/hub/src/main.nr"
		while [ $# -gt 0 ]; do
			if [ "$2" = - ]; then
				rm -f "$d/$1"
			elif [ "${2#->}" != "$2" ]; then
				ln -s "${2#->}" "$d/$1"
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

	local lock call
	lock=$(cat "$here/$ALLOWED_FILE")
	call='ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS).update(next).call(context);'
	case_ clean pass -
	case_ comments_only pass - \
		hub/src/main.nr $'// ContractInstanceRegistry::at(x).update(next)\n/* "update((Field))" /* nested */ */\ncontract Hub {}'
	case_ update_call fail 'hub/src/main.nr: names ContractInstanceRegistry' \
		hub/src/main.nr $'use contract_instance_registry_interface::ContractInstanceRegistry;\nfn f(context: PublicContext, next: ContractClassId) {\n    ContractInstanceRegistry::at(\n        CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS,\n    ).update(next).call(context);\n}'
	case_ update_call_in_update_lock fail "$ALLOWED_FILE: names ContractInstanceRegistry" \
		"$ALLOWED_FILE" "$lock
pub fn unlock(context: PublicContext, next: ContractClassId) {
    $call
}"
	case_ hidden_after_nested_comment fail 'hub/src/main.nr: names ContractInstanceRegistry' \
		hub/src/main.nr "/* /* */ // */ $call"
	case_ after_raw_string_slashes fail 'hub/src/main.nr: names ContractInstanceRegistry' \
		hub/src/main.nr "global P: str<4> = r#\"a//b\"#; $call"
	case_ after_string_slashes fail 'hub/src/main.nr: names ContractInstanceRegistry' \
		hub/src/main.nr "global P: str<4> = \"a//b\"; $call"
	case_ aliased_import fail 'names contract_instance_registry_interface' \
		hub/src/main.nr 'use contract_instance_registry_interface::ContractInstanceRegistry as Registry;'
	case_ address_only fail 'names CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS' \
		hub/src/main.nr 'use aztec::protocol::constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS as A;'
	case_ selector_string fail 'spells the selector update(' \
		hub/src/main.nr 'global S: FunctionSelector = comptime { FunctionSelector::from_signature("update((Field))") };'
	case_ raw_selector_string fail 'spells the selector set_update_delay(' \
		hub/src/main.nr 'global S: FunctionSelector = comptime { FunctionSelector::from_signature(r#"set_update_delay(u64)"#) };'
	case_ test_dir_scanned fail 'hub/src/test/lock.nr: names CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS' \
		hub/src/test/lock.nr 'use aztec::protocol::constants::CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS;'
	case_ test_file_scanned fail 'hub/src/test.nr: names ContractInstanceRegistry' \
		hub/src/test.nr "pub(crate) unconstrained fn f(context: PublicContext, next: ContractClassId) { $call }"
	case_ inline_test_module fail 'hub/src/note.nr: names ContractInstanceRegistry' \
		hub/src/note.nr $'mod test {\n    use contract_instance_registry_interface::ContractInstanceRegistry;\n}'
	case_ nested_target_scanned fail 'hub/src/target/x.nr: names ContractInstanceRegistry' \
		hub/src/target/x.nr 'use contract_instance_registry_interface::ContractInstanceRegistry;'
	case_ crate_target_skipped pass - \
		hub/target/x.nr 'use contract_instance_registry_interface::ContractInstanceRegistry;'
	case_ second_delay_call fail 'occurs 2 times' \
		"$ALLOWED_FILE" "$lock
pub fn again(context: PublicContext) {
    ContractInstanceRegistry::at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS).set_update_delay(UPDATE_DELAY).call(context,);
}"
	case_ other_delay fail 'occurs 0 times' \
		"$ALLOWED_FILE" "$(sed 's/set_update_delay(UPDATE_DELAY)/set_update_delay(600)/' "$here/$ALLOWED_FILE")"
	case_ allowed_test_text_twice fail 'occurs 2 times' \
		asp_registry/src/test/authority.nr "$(cat "$here/asp_registry/src/test/authority.nr")
unconstrained fn again() { let _ = TestEnvironment::new().public_context_at(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS, |c| c); }"
	case_ allowed_file_moved fail 'is not among the sources scanned' "$ALLOWED_FILE" - asp_registry/src/lock.nr "$lock"
	case_ linked_source fail 'symbolic link: ./hub/src/linked.nr' \
		hub/src/real.txt 'contract Elsewhere {}' hub/src/linked.nr '->real.txt'
	case_ linked_directory fail 'symbolic link: ./hub/src/more' \
		hub/elsewhere/x.txt 'contract Elsewhere {}' hub/src/more '->../elsewhere'
	case_ link_named_target fail 'symbolic link: ./hub/target' \
		hub/elsewhere/x.nr 'contract Elsewhere {}' hub/target '->elsewhere'
	case_ name_with_newline fail $'hub/src/a\nb.nr: names ContractInstanceRegistry' \
		$'hub/src/a\nb.nr' 'use contract_instance_registry_interface::ContractInstanceRegistry;'
	# A directory `find` cannot read must fail the scan, not shorten the list. Skipped as root, which reads it.
	if [ "$(id -u)" != 0 ]; then
		mkdir -p "$SELF_TEST_TMP/unreadable/hub/src"
		cp -r "$SELF_TEST_TMP/clean/." "$SELF_TEST_TMP/unreadable/"
		printf '%s\n' "$call" >"$SELF_TEST_TMP/unreadable/hub/src/main.nr"
		chmod 000 "$SELF_TEST_TMP/unreadable/hub/src"
		if out=$(scan "$SELF_TEST_TMP/unreadable" 2>&1) || ! grep -qF 'could not list every' <<<"$out"; then
			echo "✖ self-test unreadable: $out" >&2
			fails=1
		else
			echo "✔ self-test unreadable"
		fi
		chmod 755 "$SELF_TEST_TMP/unreadable/hub/src"
		mkdir -p "$SELF_TEST_TMP/unreadable_file"
		cp -r "$SELF_TEST_TMP/clean/." "$SELF_TEST_TMP/unreadable_file/"
		printf '%s\n' "$call" >"$SELF_TEST_TMP/unreadable_file/hub/src/main.nr"
		chmod 000 "$SELF_TEST_TMP/unreadable_file/hub/src/main.nr"
		if out=$(scan "$SELF_TEST_TMP/unreadable_file" 2>&1) || ! grep -qF 'could not read hub/src/main.nr' <<<"$out"; then
			echo "✖ self-test unreadable_file: $out" >&2
			fails=1
		else
			echo "✔ self-test unreadable_file"
		fi
		chmod 644 "$SELF_TEST_TMP/unreadable_file/hub/src/main.nr"
	fi
	mkdir -p "$SELF_TEST_TMP/empty/hub/src"
	printf 'not noir\n' >"$SELF_TEST_TMP/empty/hub/src/main.txt"
	if out=$(scan "$SELF_TEST_TMP/empty" 2>&1) || ! grep -qF 'no Noir source' <<<"$out"; then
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
