#!/usr/bin/env bash
# Sole-consumer invariant: the hub consumes L1→L2 messages at exactly two sites, `_bind` (the
# factory's `register` message) and `claim_from_pool` (a pool withdrawal's bridge message), and no
# path dependency consumes at all. `claim_from_pool` must take the recipient from its caller and
# rebuild both the content and the secret from its own arguments, so a claim is never a bearer
# instrument: a stray consume, a raw secret, a recipient or portal from a parameter, or a content or
# commitment built any other way would let a party holding a deposit's data redirect or forge it. The
# token also relies on the recipient being the caller: it delivers the mint under the recipient's own
# secret, which a prover without the recipient's keys cannot write.
#
# A static tripwire: the TXE cases prove the semantics; this pins the dataflow they rely on. Sources
# are scanned with comments removed and each string literal (raw ones included) hex-encoded, so no
# string can fake code or unbalance a brace, then flattened to one line so a multi-line signature or
# body matches one regex. Every source counts, tests included: Noir compiles a crate's test module
# with it. `--self-test` replays crafted regressions, each of which must fail with its own reason.
#
# The nullifier primitives are banned in the hub and every path dependency, except the statements in
# EXEMPT_* below. A message's nullifier is pushed by the contract that consumes it, under that
# contract's address (aztec-nr v6.0.0 `PrivateContext::consume_l1_to_l2_message`), and every pushed
# nullifier is siloed with the address of the frame that pushed it (`push_nullifier_unsafe`). An
# `#[external]` entrypoint builds its own context from the kernel's inputs, so it always runs as its
# own contract and cannot nullify or pre-empt a hub message. An `#[internal]` function or a
# `#[contract_library_method]` takes its caller's context and runs as whoever calls it, the hub
# included, so neither is ever exempt. A root crate is never exempt either.
#
# The same scan pins the token's S1 tag to one emitter. `emit_private_log_unsafe` and
# `emit_raw_note_log_unsafe` write a log under a tag the caller chooses, which the kernel silos with the
# emitting contract; every other log goes through aztec-nr's message delivery, whose tag is a hash
# computed in the circuit. So only these two primitives could put a log under the token's S1 tag, and
# they are banned in the hub and every path dependency except the two statements of the token's
# `publish_validity` recorded below. That function is the one that proves an S1's anchor and binds a
# screened S1's transaction to its window; a log under the tag from anywhere else would skip both.
#
# Usage: check-sole-consumer.sh [--self-test | <hub crate dir>]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# One record per exempt statement, under a stable name: crate, file, function header, statement, and
# optionally a function name. Every condition must hold, or the statement counts and the violation
# names the condition and the record to update:
# - the crate is a contract-type path dependency in the hub's sibling directory of its name, and its
#   Nargo.toml names it plainly in [package] (no multi-line string anywhere in the file);
# - neither it nor its path dependencies hold `quote`, a `comptime` item or an alias named `external`
#   or `internal`, so no user macro can copy or rewrite the function and the attribute is aztec-nr's;
# - the header is in the file once, with no other attribute before it, and the statement is once in
#   its brace-matched body;
# - a record's function name appears nowhere else in the crate. The function is private, and Noir
#   refuses a call to it from any other module, so only `nargo test` runs it.
# The header and statement texts are deliberate pins: any edit to an exempt push must edit its record.
# `shield`, `open_request` and `pay_request` are private entrypoints, so they run as the token: a
# request's validity, its completion and its ephemeral key's nullifier are the token's own. The tests
# push from the token's address in TXE. The test stub's `mint_with_validity` is a private entrypoint
# too, so its nullifier is siloed under the stub's address.
EXEMPTIONS=()
declare -A EXEMPT_CRATE=() EXEMPT_FILE=() EXEMPT_HEAD=() EXEMPT_STMT=() EXEMPT_ONCE=()
PUBLISH_HEAD='pub(crate) fn publish_validity(context: &mut PrivateContext, token: AztecAddress) {'

# exempt <name> <crate> <file> <header> <statement> [<function named once>]; records apply in this order.
exempt() {
	[ -z "${EXEMPT_CRATE[$1]+set}" ] || { echo "SOLE-CONSUMER: exemption $1 is recorded twice" >&2; exit 1; }
	EXEMPTIONS+=("$1")
	EXEMPT_CRATE[$1]=$2
	EXEMPT_FILE[$1]=$3
	EXEMPT_HEAD[$1]=$4
	EXEMPT_STMT[$1]=$5
	EXEMPT_ONCE[$1]=${6:-}
}

exempt s1_header labelled_token src/validity.nr "$PUBLISH_HEAD" \
	'context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, header);'
exempt s1_chunks labelled_token src/validity.nr "$PUBLISH_HEAD" \
	'context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, validity_chunk(payload, c));'
exempt shield_birth labelled_token src/main.nr \
	'#[external("private")] fn shield(to: AztecAddress, amount: u128) {' \
	'self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));'
exempt shield_repeat_test labelled_token src/test/shield.nr \
	'#[test(should_fail_with = "NullifierLeafValue is not updateable")] unconstrained fn shield_failure_repeated_secret() {' \
	's.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(repeat));' \
	shield_failure_repeated_secret
exempt request_validity labelled_token src/main.nr \
	'#[external("private")] fn open_request() -> Field {' \
	'self.context.push_nullifier_unsafe(partial.validity(key_hash, intake, eph_pk.x));'
exempt request_completion labelled_token src/main.nr \
	'#[external("private")] fn pay_request(commitment: Field, key: Field, eph_x: Field, amount: u128) {' \
	'self.context.push_nullifier_unsafe(partial.completion_nullifier());'
exempt request_ephemeral labelled_token src/main.nr \
	'#[external("private")] fn pay_request(commitment: Field, key: Field, eph_x: Field, amount: u128) {' \
	'self.context.push_nullifier_unsafe(request_ephemeral_nullifier(eph_x));'
exempt request_twin_test labelled_token src/test/request.nr \
	'#[test(should_fail_with = "Attempted to emit duplicate siloed nullifier")] unconstrained fn pay_request_failure_second_payment_under_one_ephemeral_key() {' \
	's.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(twin_validity));' \
	pay_request_failure_second_payment_under_one_ephemeral_key
exempt stub_validity_nullifier bridge_stub src/main.nr \
	'#[external("private")] fn mint_with_validity(token: AztecAddress, to: AztecAddress, amount: u128, label: Field, nullifier: Field) {' \
	'self.context.push_nullifier_unsafe(nullifier);'

# Removes comments (nested block comments included, as Noir nests them) and hex-encodes each string
# literal's contents, raw strings (`r#"…"#`) included, in one string-aware pass, so neither a comment
# nor a string can hide or fake live code.
clean() {
	perl -0777 -ne '
		my ($s, $o, $i, $d) = ($_, "", 0, 0);
		my $n = length $s;
		while ($i < $n) {
			my $two = substr($s, $i, 2);
			if ($d > 0) {
				if ($two eq "/*") { $d++; $i += 2 } elsif ($two eq "*/") { $d--; $i += 2; $o .= " " if !$d } else { $i++ }
				next;
			}
			if ($two eq "/*") { $d = 1; $i += 2; next }
			if ($two eq "//") { my $j = index($s, "\n", $i); $i = $j < 0 ? $n : $j; next }
			my $c = substr($s, $i, 1);
			if ($c eq "r" && ($i == 0 || substr($s, $i - 1, 1) !~ /\w/) && substr($s, $i, 300) =~ /^r(#*)"/) {
				my $end = "\"" . $1;
				my $from = $i + length($1) + 2;
				my $j = index($s, $end, $from);
				$j = $n if $j < 0;
				$o .= "\"x" . unpack("H*", substr($s, $from, $j - $from)) . "\"";
				$i = $j + length $end;
				next;
			}
			if ($c eq "\"") {
				my $j = $i + 1;
				while ($j < $n && substr($s, $j, 1) ne "\"") { $j += substr($s, $j, 1) eq "\\" ? 2 : 1 }
				$o .= "\"x" . unpack("H*", substr($s, $i + 1, $j - $i - 1)) . "\"";
				$i = $j + 1;
				next;
			}
			$o .= $c;
			$i++;
		}
		print $o;
	' | tr '\n\t' '  ' | tr -s ' '
}

violation() {
	echo "SOLE-CONSUMER VIOLATION: $*" >&2
	return 1
}

# Occurrences (not lines) of the ERE $1 in $2.
count() {
	local n
	n=$(printf '%s' "$2" | grep -oE -- "$1" | wc -l) || true
	echo $((n))
}

# Every source of the crate at $1, each cleaned on its own (a comment left open at the end of one
# file must not swallow the next), then flattened.
crate_source() {
	local f
	while IFS= read -r -d '' f; do
		clean <"$f"
		printf ' '
	done < <(find "$1/src" -name '*.nr' -print0 | sort -z)
}

# Records why an exemption does not apply, for the violation that the counted statement then causes.
drift() {
	printf '%s\n' "$*" >>"$DRIFT_LOG"
}

# The cleaned text $1 without the statement $3, if the cleaned header $2 is there exactly once with
# no attribute before it and its brace-matched body holds $3 exactly once. Otherwise $1 unchanged,
# exiting 2 (header not there once), 3 (an attribute before it), 4 (body never closes) or 5
# (statement not in the body once).
drop_exempt() {
	printf '%s' "$1" | HEAD="$2" STMT="$3" perl -0777 -ne '
		my ($s, $h, $t) = ($_, $ENV{HEAD}, $ENV{STMT});
		my $at = index($s, $h);
		if ($at < 0 || index($s, $h, $at + 1) >= 0) { print $s; exit 2 }
		my $pre = substr($s, 0, $at);
		$pre =~ s/\s+\z//;
		if ($pre ne "" && $pre !~ /[{};]\z/) { print $s; exit 3 }
		my ($open, $d, $i) = ($at + length($h) - 1, 0, 0);
		for ($i = $open; $i < length $s; $i++) {
			my $c = substr($s, $i, 1);
			$d++ if $c eq "{";
			$d-- if $c eq "}";
			last if !$d;
		}
		if ($d) { print $s; exit 4 }
		my $body = substr($s, $open, $i - $open + 1);
		my $k = index($body, $t);
		if ($k < 0 || index($body, $t, $k + 1) >= 0) { print $s; exit 5 }
		substr($body, $k, length $t) = "";
		print substr($s, 0, $open), $body, substr($s, $i + 1);
	'
}

# "<name> <type>" from the [package] table of the Nargo.toml at $1; nothing unless each key is there
# exactly once as a plain string and the file holds no multi-line string.
package_id() {
	perl -ne '
		our ($table, $bad, %seen, %value);
		$table //= "";
		$bad = 1 if /"""|\x27\x27\x27/;
		if (/^\s*\[([^\]]*)\]\s*(#.*)?$/) { ($table = $1) =~ s/\s//g; next }
		next if $table ne "package";
		if (/^\s*(name|type)\s*=\s*"([^"\\]*)"\s*(#.*)?$/) { $seen{$1}++; $value{$1} = $2; next }
		$bad = 1 if /^\s*["\x27]?(name|type)\b/;
		END { print "$value{name} $value{type}" if !$bad && ($seen{name} // 0) == 1 && ($seen{type} // 0) == 1 }
	' "$1"
}

# Whether the crate at $1 and its path dependencies hold no `quote`, no `comptime` item (a
# `comptime { … }` block stays allowed) and no alias that makes `external` or `internal` name another
# item, so neither a user macro nor a renamed one can copy or rewrite the exempt function.
macro_free() {
	local dir
	local -a dirs=("$1")
	mapfile -t -O 1 dirs < <(path_deps "$1")
	for dir in "${dirs[@]}"; do
		[ -n "$dir" ] || continue
		[ "$(count '\bquote\b|\bcomptime\b[[:space:]]*[^{[:space:]]|\bas[[:space:]]+(external|internal)\b' "$(crate_source "$dir")")" -eq 0 ] || return 1
	done
}

# Why the path dependency at $1, claiming exempt crate $2, cannot hold exemptions for the hub at $3,
# given its "<name> <type>" $4; nothing if it can.
crate_drift() {
	local dep="$1" claim="$2" hub="$3" id="$4"
	if [ "$id" != "$claim ${id#* }" ] || [ -z "$id" ]; then
		echo "its Nargo.toml must give [package] name = \"$claim\" and a type once each, as plain strings, with no multi-line string"
	elif [ "$id" != "$claim contract" ]; then
		echo "it is not a contract"
	elif [ "$dep" != "$(cd -P "$hub/.." && pwd)/$claim" ]; then
		echo "it is not in the hub's sibling directory $claim"
	elif ! macro_free "$dep"; then
		echo "it or a path dependency holds quote, a comptime item or an alias named external or internal"
	fi
}

# Every source of the path dependency at $1 of the hub at $2, cleaned and flattened, without the
# exempt statements that meet every condition above. Each that does not is recorded by `drift`.
dep_source() {
	local dep="$1" hub="$2" id claim c why f x k all head stmt out rc found
	local -a files=() texts=()
	while IFS= read -r -d '' f; do
		files+=("${f#"$dep/"}")
		texts+=("$(clean <"$f")")
	done < <(find "$dep/src" -name '*.nr' -print0 | sort -z)
	id=$(package_id "$dep/Nargo.toml")
	claim=""
	for x in "${EXEMPTIONS[@]}"; do
		c=${EXEMPT_CRATE[$x]}
		if [ "$c" = "$(basename "$dep")" ] || [ "$c" = "${id% *}" ]; then claim=$c; fi
	done
	if [ -n "$claim" ]; then
		why=$(crate_drift "$dep" "$claim" "$hub" "$id")
		if [ -n "$why" ]; then
			drift "$claim no longer qualifies for its exemptions: $why"
			claim=""
		fi
	fi
	all="${texts[*]}"
	for x in "${EXEMPTIONS[@]}"; do
		[ -n "$claim" ] && [ "${EXEMPT_CRATE[$x]}" = "$claim" ] || continue
		if [ -n "${EXEMPT_ONCE[$x]}" ] && [ "$(count "\\b${EXEMPT_ONCE[$x]}\\b" "$all")" -ne 1 ]; then
			drift "$claim: ${EXEMPT_ONCE[$x]}, pinned by exemption $x, does not appear exactly once in the crate; update exemption $x in the same change"
			continue
		fi
		head=$(printf '%s' "${EXEMPT_HEAD[$x]}" | clean)
		stmt=$(printf '%s' "${EXEMPT_STMT[$x]}" | clean)
		found=""
		for k in "${!files[@]}"; do
			[ "${files[$k]}" = "${EXEMPT_FILE[$x]}" ] || continue
			found=1
			rc=0
			out=$(drop_exempt "${texts[$k]}" "$head" "$stmt") || rc=$?
			texts[k]=$out
			case $rc in
			2) drift "$claim ${EXEMPT_FILE[$x]}: the header pinned by exemption $x is not there exactly once; update exemption $x in the same change" ;;
			3) drift "$claim ${EXEMPT_FILE[$x]}: an attribute precedes the header pinned by exemption $x; update exemption $x in the same change" ;;
			4) drift "$claim ${EXEMPT_FILE[$x]}: the body under the header pinned by exemption $x does not close" ;;
			5) drift "$claim ${EXEMPT_FILE[$x]}: the statement pinned by exemption $x is not in that function's body exactly once; update exemption $x in the same change" ;;
			esac
		done
		[ -n "$found" ] || drift "$claim ${EXEMPT_FILE[$x]}: the file pinned by exemption $x is gone; update exemption $x in the same change"
	done
	printf '%s ' "${texts[@]}"
}

# The path dependencies the Nargo.toml at $1 declares, one per line. A manifest must keep to these
# lines, so that no TOML spelling declares a dependency this reader misses and every source stays
# under src/: blank or comment lines; `[package]` then one of a fixed list of keys set to a string or
# a one-line array of strings (every other key is refused on purpose, `entry`, `backend` and
# `expression_width` included, even where nargo reads it); `[dependencies]` then a lower-case `name = { path = string }`
# (so no crate shares a name with a type the hub uses) or a git source of `git`, `tag`, `rev`,
# `branch` and `directory` strings. A string holds no escape. Otherwise prints only the number of the
# first other line and fails.
manifest_paths() {
	perl -ne '
		our ($table, $bad, @paths);
		BEGIN { $table = "" }
		my $str = qr/(?:"[^"\\]*"|\x27[^\x27]*\x27)/;
		my $tail = qr/\s*(?:#.*)?$/;
		my $key = qr/(?:name|type|authors|compiler_version|version|description|license)/;
		my $crate = qr/[a-z0-9_-]+/;
		my $git = qr/(?:git|tag|rev|branch|directory) *= *$str/;
		chomp;
		next if /^\s*(?:#.*)?$/;
		if (/^\[(package|dependencies)\]$tail/) { $table = $1; next }
		next if $table eq "package" && /^$key *= *(?:$str|\[ *(?:$str(?: *, *$str)*)? *,? *\])$tail/;
		if ($table eq "dependencies" && /^$crate *= *\{ *path *= *($str) *\}$tail/) { push @paths, substr($1, 1, -1); next }
		next if $table eq "dependencies" && /^$crate *= *\{ *$git(?: *, *$git)* *\}$tail/;
		print "$.\n";
		$bad = 1;
		exit 1;
		END { print map { "$_\n" } @paths if !$bad }
	' "$1"
}

# The transitive path dependencies of the crate at $1, one directory per line.
path_deps() {
	local -a queue=("$1")
	local seen=" $1 " dir rel dep rels
	while [ "${#queue[@]}" -gt 0 ]; do
		dir="${queue[0]}"
		queue=("${queue[@]:1}")
		[ -f "$dir/Nargo.toml" ] || { violation "$(basename "$dir") has no Nargo.toml"; return 1; }
		rels=$(manifest_paths "$dir/Nargo.toml") ||
			{ violation "$(basename "$dir")/Nargo.toml line $rels is not in a form the guard reads"; return 1; }
		while IFS= read -r rel; do
			[ -n "$rel" ] || continue
			# Physically, as nargo resolves it: a logical `cd` drops a `..` after a link textually.
			dep="$(cd -P "$dir/$rel" 2>/dev/null && pwd)" || { echo "SOLE-CONSUMER: unresolvable path dependency $rel of $dir" >&2; return 1; }
			case "$seen" in *" $dep "*) continue ;; esac
			seen="$seen$dep "
			queue+=("$dep")
			printf '%s\n' "$dep"
		done <<<"$rels"
	done
}

# The body of the one function named $1 in $2 (signature included, up to the next `fn`).
fn_body() {
	printf '%s' "$2" | sed -E "s/.*fn $1[[:space:]]*\(/(/; s/ fn .*//"
}

# shellcheck disable=SC2016
# Perl: `names(LIST)` prints every name a comma-separated list of patterns binds. Each pattern loses
# its own type annotation (a lone `:` outside its brackets) and its path segments (`crate::`); every
# other lower-case word counts, struct fields included, so a pattern can over-report but not hide.
PATTERN_NAMES_PL='
	sub names {
		my ($s, $d, $cur, @pats) = (shift, 0, "");
		for my $ch (split //, $s) {
			$d++ if $ch =~ /[({\[]/;
			$d-- if $ch =~ /[)}\]]/;
			if ($ch eq "," && !$d) { push @pats, $cur; $cur = ""; next }
			$cur .= $ch;
		}
		for my $pat (@pats, $cur) {
			my ($e, $out) = (0, "");
			for (my $i = 0; $i < length $pat; $i++) {
				my $ch = substr($pat, $i, 1);
				$e++ if $ch =~ /[({\[]/;
				$e-- if $ch =~ /[)}\]]/;
				if ($ch eq ":" && substr($pat, $i + 1, 1) eq ":") { $out .= "::"; $i++; next }
				last if $ch eq ":" && !$e;
				$out .= $ch;
			}
			$out =~ s/\b[a-z_][a-z0-9_]*\s*:://g;
			while ($out =~ /\b([a-z_][a-z0-9_]*)\b/g) { print "$1\n" unless $1 eq "mut" }
		}
	}'

# Every name a `let`, a `for` or a closure's parameters bind in $1. A closure is a `|` where an
# expression starts (after `(`, `[`, `,`, `=`, `{`, `;`, `:`, `=>` or `return`), where no `|`
# operator can stand. A closure's parameters bind only inside it, so a closure nested directly in
# another needs no reading of its own: no top-level statement sees either.
bound_names() {
	printf '%s' "$1" | perl -ne "$PATTERN_NAMES_PL"'
		while (/\blet\s+(.*?)\s*=(?!=)/g) { names($1) }
		while (/\bfor\s+(.*?)\s+in\b/g) { names($1) }
		while (/(?:^|[(\[,={;:]|=>|\breturn)\s*\|([^|]*)\|/g) { names($1) }'
}

# The names of the parameters in the list $1 that are a plain identifier, not a pattern.
plain_params() {
	printf '%s' "$1" | perl -0777 -ne '
		my ($d, $cur, $prev) = (0, "", "");
		for my $c (split //, "$_,") {
			if ($c =~ /[<(\[{]/) { $d++ } elsif ($c =~ /[)\]}]/ || ($c eq ">" && $prev ne "-")) { $d-- }
			$prev = $c;
			if ($c eq "," && !$d) { print "$1\n" if $cur =~ /^\s*([a-z_][a-z0-9_]*)\s*:/; $cur = ""; next }
			$cur .= $c;
		}'
}

# The names the parameter list $1 binds.
param_names() {
	printf '%s' "$1" | perl -0777 -ne "$PATTERN_NAMES_PL"' names($_)'
}

# The parameter list, without its parentheses, of the function whose text from its parameters on is
# $1; fails if the list never closes.
fn_params() {
	printf '%s' "$1" | perl -0777 -ne '
		my $d = 0;
		for my $i (0 .. length($_) - 1) {
			my $c = substr($_, $i, 1);
			$d++ if $c eq "(";
			$d-- if $c eq ")";
			if (!$d) { print substr($_, 1, $i - 1); exit 0 }
		}
		exit 1'
}

# Whether the cleaned header $2 is in $1 exactly once, with no attribute before it.
lone_header() {
	printf '%s' "$1" | HEAD="$2" perl -0777 -ne '
		my $at = index($_, $ENV{HEAD});
		exit 1 if $at < 0 || index($_, $ENV{HEAD}, $at + 1) >= 0;
		my $pre = substr($_, 0, $at);
		$pre =~ s/\s+\z//;
		exit($pre eq "" || $pre =~ /[{};]\z/ ? 0 : 1)'
}

# The top-level statements of the function whose text from its parameters on is $1, one per line:
# each ends at a `;`, or at a block's `}`, outside any nested brace, parenthesis or bracket.
top_statements() {
	printf '%s' "$1" | perl -0777 -ne '
		my $s = $_;
		my $i = index($s, "{");
		exit 1 if $i < 0;
		my ($b, $p, $cur) = (1, 0, "");
		for ($i++; $i < length $s; $i++) {
			my $c = substr($s, $i, 1);
			if ($c eq "{") { $b++ } elsif ($c eq "}") { $b-- } elsif ($c eq "(" || $c eq "[") { $p++ } elsif ($c eq ")" || $c eq "]") { $p-- }
			last if !$b;
			$cur .= $c;
			next unless $b == 1 && !$p && ($c eq ";" || $c eq "}");
			$cur =~ s/^\s+|\s+$//g;
			print "$cur\n" if $cur ne ";";
			$cur = "";
		}
		$cur =~ s/^\s+|\s+$//g;
		print "$cur\n" if $cur ne "";
	'
}

# The name bound by the single `let NAME = $2;` in $1; fails unless there is exactly one.
bind_once() {
	local hits
	hits=$(printf '%s' "$1" | grep -oE -- "let [a-z][a-z0-9_]* = $2;") || true
	[ -n "$hits" ] && [ "$(printf '%s\n' "$hits" | wc -l)" -eq 1 ] || return 1
	printf '%s' "$hits" | sed -E 's/^let ([a-z][a-z0-9_]*) = .*/\1/'
}

# Fails with $3 if any name in $2 is bound more than once (or, with $4 = 0, at all) in $1.
assert_bound() {
	local body="$1" names="$2" fn="$3" want="${4:-1}" name n all
	all=$(bound_names "$body")
	for name in $names; do
		n=$(printf '%s\n' "$all" | grep -cxF -- "$name") || true
		[ "$n" -le "$want" ] || { violation "$fn rebinds $name"; return 1; }
	done
}

# The inputs `claim_from_pool`'s dataflow reads, each a parameter: as a parameter it can be neither
# rebound nor assigned (below), so a local of the same name cannot stand in for it.
CLAIM_INPUTS="token amount nullifier change_precommitment label claim_salt message_leaf_index"

# The operands `_bind` hashes and consumes besides its two locals; a local named as one would change
# what the hash or the consume reads.
BIND_OPERANDS="self get_register_content_hash erc20 portal name_word symbol_word decimals register_leaf_index"

check_bind() {
	local src="$1" body f c name
	[ "$(count 'fn _bind ?\(' "$src")" -eq 1 ] || { violation "no single _bind function"; return 1; }
	lone_header "$src" "$(printf '%s' '#[internal("private")] fn _bind(' | clean)" ||
		{ violation "_bind is not marked #[internal(\"private\")] alone"; return 1; }
	body=$(fn_body _bind "$src")
	# The sender is the storage-bound factory, read in this body, not a parameter; the content is the
	# register hash of the arguments. Their local names are free, as in claim_from_pool.
	f=$(bind_once "$body" 'self\.storage\.l1_factory\.read\(\)') ||
		{ violation "_bind does not bind the factory once to self.storage.l1_factory.read()"; return 1; }
	c=$(bind_once "$body" 'get_register_content_hash\(erc20, portal, name_word, symbol_word, decimals\)') ||
		{ violation "_bind does not compute the content once as get_register_content_hash(erc20, portal, name_word, symbol_word, decimals)"; return 1; }
	for name in $f $c; do
		case " $BIND_OPERANDS " in *" $name "*) violation "_bind binds $name over an operand of the register hash or the consume"; return 1 ;; esac
	done
	assert_bound "$body" "$f $c" _bind || return 1
	# The secret is the factory's public constant, imported under its own name and named nowhere else
	# in the crate but the consume: an alias, global, local, parameter or second import of that name
	# would let the hub consume with another value.
	printf '%s' "$src" | grep -qE 'use register_hash_lib::(REGISTER_SECRET;|\{ ?([^{}]*, ?)?REGISTER_SECRET ?[,}])' ||
		{ violation "the hub does not import REGISTER_SECRET from register_hash_lib"; return 1; }
	printf '%s' "$body" |
		grep -qE "consume_l1_to_l2_message\([a-z][a-z0-9_]*, \[REGISTER_SECRET\], $f, register_leaf_index\)" ||
		{ violation "_bind does not consume [REGISTER_SECRET] from l1_factory"; return 1; }
	[ "$(count '\bREGISTER_SECRET\b' "$src")" -eq 2 ] ||
		{ violation "REGISTER_SECRET is named beyond its import and _bind's consume"; return 1; }
	# The matches above can sit in a branch never taken or a loop that rebinds a name; as the body's
	# first three statements, the consume runs on every call, with the storage-read sender.
	local rest="${body#*\{}"
	[[ ${rest# } == "let $f = self.storage.l1_factory.read(); let $c = get_register_content_hash(erc20, portal, name_word, symbol_word, decimals); self.context.consume_l1_to_l2_message($c, [REGISTER_SECRET], $f, register_leaf_index);"* ]] ||
		{ violation "_bind does not open with the factory read, the content hash and the consume"; return 1; }
}

# The recipient is the caller; the portal is the claimed token's; the commitment, secret and
# content are rebuilt from the arguments; the consume and the mint use exactly those values.
check_claim() {
	local src="$1" body params r p k s c
	[ "$(count 'fn claim_from_pool ?\(' "$src")" -eq 1 ] || { violation "no single claim_from_pool function"; return 1; }
	lone_header "$src" "$(printf '%s' '#[external("private")] fn claim_from_pool(' | clean)" ||
		{ violation "claim_from_pool is not marked #[external(\"private\")] alone"; return 1; }
	body=$(fn_body claim_from_pool "$src")
	params=$(fn_params "$body") || { violation "claim_from_pool's parameter list does not close"; return 1; }
	! printf '%s' "$params" | grep -qE '\bmut\b' || { violation "claim_from_pool takes a mutable parameter"; return 1; }
	# A mutable reference changes `self`'s storage or context, or a pinned value, with no assignment.
	! printf '%s' "$body" | grep -qE '&[[:space:]]*mut\b' || { violation "claim_from_pool takes a mutable reference"; return 1; }
	local args assigned name plain
	plain=" $(plain_params "$params" | tr '\n' ' ')"
	for name in $CLAIM_INPUTS; do
		case $plain in *" $name "*) ;; *) violation "claim_from_pool does not take $name"; return 1 ;; esac
	done
	args=$(param_names "$params" | tr '\n' ' ')
	! printf '%s' "$params" | grep -qi secret || { violation "claim_from_pool takes a secret parameter"; return 1; }

	r=$(bind_once "$body" 'self\.msg_sender\(\)') ||
		{ violation "claim_from_pool does not bind the recipient once to self.msg_sender()"; return 1; }
	p=$(bind_once "$body" 'self\.storage\.portal_of\.at\(token\)\.read\(\)') ||
		{ violation "claim_from_pool does not read the portal once from portal_of.at(token)"; return 1; }
	k=$(bind_once "$body" 'hash_2\(\[change_precommitment, label\]\)') ||
		{ violation "claim_from_pool does not compute the commitment once as hash_2([change_precommitment, label])"; return 1; }
	s=$(bind_once "$body" "derive_claim_secret\(claim_salt, $r\)") ||
		{ violation "claim_from_pool does not derive the secret once from (claim_salt, recipient)"; return 1; }
	c=$(bind_once "$body" "bridge_content_v1\(nullifier, $k, amount\)") ||
		{ violation "claim_from_pool does not build the content once with bridge_content_v1(nullifier, commitment, amount)"; return 1; }

	assert_bound "$body" "$r $p $k $s $c" claim_from_pool || return 1
	assert_bound "$body" "self $args" claim_from_pool 0 || return 1
	# An assignment changes a value without a binding: to `self` (its storage or context), a pinned
	# local or a parameter.
	assigned=$(printf '%s' "$body" | NAMES="self $r $p $k $s $c $args" perl -ne '
		my %pinned = map { $_ => 1 } split " ", $ENV{NAMES};
		while (/(?<![\w.:])(?<!let )(?<!mut )([a-z_][a-z0-9_]*)(?:\s*(?:\.\s*\w+|\[[^\]]*\]))*\s*(?:[-+*\/%&|^]|<<|>>)?=(?![=>])/g) {
			if ($pinned{$1}) { print $1; exit }
		}')
	[ -z "$assigned" ] || { violation "claim_from_pool assigns to $assigned"; return 1; }

	if [ "$(count 'consume_l1_to_l2_message\(' "$body")" -ne 1 ] ||
		! printf '%s' "$body" | grep -qE "consume_l1_to_l2_message\($c, \[$s\], $p, message_leaf_index\)"; then
		violation "claim_from_pool does not consume (content, [secret], portal, message_leaf_index)"
		return 1
	fi
	local mint="self.call(LabelledToken::at(token).mint_from_bridge($r, amount, label));"
	printf '%s' "$body" | grep -qF -- "$mint" ||
		{ violation "claim_from_pool does not mint with self.call(LabelledToken::at(token).mint_from_bridge(recipient, amount, label))"; return 1; }

	# The matches above can sit in a branch never taken, a loop or a closure, or ahead of the binding
	# they read. As top-level statements, each binding follows the ones it reads, then the consume,
	# then the mint, run on every call.
	local stmt seen="" state=binding
	while IFS= read -r stmt; do
		case $state in
		binding)
			case $stmt in
			"let $r = self.msg_sender();") seen="$seen r" ;;
			"let $p = self.storage.portal_of.at(token).read();") seen="$seen p" ;;
			"let $k = hash_2([change_precommitment, label]);") seen="$seen k" ;;
			"let $s = derive_claim_secret(claim_salt, $r);") case $seen in *r*) seen="$seen s" ;; esac ;;
			"let $c = bridge_content_v1(nullifier, $k, amount);") case $seen in *k*) seen="$seen c" ;; esac ;;
			"self.context.consume_l1_to_l2_message($c, [$s], $p, message_leaf_index);") state=consumed ;;
			esac
			;;
		consumed)
			[ "$stmt" = "$mint" ] && state=minted
			break
			;;
		esac
	done <<<"$(top_statements "$body")"
	[ "$(printf '%s' "$seen" | wc -w)" -eq 5 ] && [ "$state" = minted ] ||
		{ violation "claim_from_pool does not bind its five values, consume, then mint, as top-level statements"; return 1; }
}

# Each item the pinned dataflow names, the hub's dependency that must provide it, that dependency's
# directory beside the hub, and how the hub uses the item: as a function it calls, or as the head of
# a path (the token's interface, `LabelledToken::at`).
PINNED_IMPORTS="get_register_content_hash:register_hash_lib:register_hash:call derive_claim_secret:claim_secret_lib:claim_secret:call bridge_content_v1:bridge_message:bridge_message:call hash_2:pp_hash:pp_hash:call LabelledToken:labelled_token:labelled_token:path"

# The pinned dataflow names each item above, so each must be its dependency's: every mention of the
# dependency heads a `use` path, the dependency is the hub's sibling directory of its name, every
# mention of the item is a plain import from it or its use (a call; a path), and no glob import, in
# any spelling, brings in another. src/main.nr, which holds the contract, imports each function
# itself. The token's crate is pinned only once the hub names it: the exemptions' own checks place it.
check_imports() {
	local crate="$1" src="$2" entry item dep dir form main rest
	[ "$(count '\buse\b[^;]*\*' "$src")" -eq 0 ] || { violation "the hub imports by glob"; return 1; }
	main=$(clean <"$crate/src/main.nr")
	for entry in $PINNED_IMPORTS; do
		IFS=: read -r item dep dir form <<<"$entry"
		[ "$(count "\\b$dep\\b" "$src")" -eq "$(count "(^|[^[:alnum:]_:])use $dep::" "$src")" ] ||
			{ violation "the hub names $dep other than as the head of a use path"; return 1; }
		if [ "$form" = call ] || [ "$(count "\\b$dep\\b" "$src")" -ne 0 ]; then
			grep -qE "^$dep *= *\\{ *path *= *[\"']\\.\\./${dir}[\"'] *\\}[[:space:]]*(#.*)?\$" "$crate/Nargo.toml" ||
				{ violation "the hub does not take $dep from its sibling directory $dir"; return 1; }
		fi
		if [ "$form" = call ]; then
			printf '%s' "$main" | grep -qE "use $dep::($item;|\\{ ?([^{}]*, ?)?$item ?[,}])" ||
				{ violation "src/main.nr does not import $item from $dep"; return 1; }
		fi
		rest=$(printf '%s' "$src" | ITEM="$item" DEP="$dep" FORM="$form" perl -pe '
			s/\buse \Q$ENV{DEP}\E::(?:\{ ?\w+(?: ?, ?\w+)* ?,? ?\}|\w+) ?;//g;
			if ($ENV{FORM} eq "call") { s/(?<![\w.:])(?<!fn )\Q$ENV{ITEM}\E ?\(/(/g } else { s/(?<![\w.:])\Q$ENV{ITEM}\E ?:://g }')
		[ "$(count "\\b$item\\b" "$rest")" -eq 0 ] ||
			{ violation "the hub names $item other than in a ${form/path/path head} or a plain import from $dep"; return 1; }
	done
}

# Returns 0 if the hub crate at $1 upholds the invariant, 1 with one reason on stderr otherwise.
check_crate() {
	local rc=0
	DRIFT_LOG=$(mktemp)
	check_hub "$1" || rc=$?
	rm -f "$DRIFT_LOG"
	return "$rc"
}

check_hub() {
	local crate="$1" src deps dep n line why
	[ -f "$crate/src/main.nr" ] || { echo "SOLE-CONSUMER: no such crate: $crate" >&2; return 1; }
	src=$(crate_source "$crate")
	deps=$(path_deps "$crate") || return 1

	# `find` does not descend into a linked directory, while nargo follows it, so a link would hide
	# source from every scan below.
	while IFS= read -r dep; do
		[ -n "$dep" ] || continue
		[ -z "$(find "$dep" -type l -print -quit)" ] ||
			{ violation "the hub or a path dependency holds a symbolic link"; return 1; }
	done <<<"$crate
$deps"
	n=$(count 'consume_l1_to_l2_message' "$src")
	[ "$n" -eq 2 ] || { violation "expected 2 consume_l1_to_l2_message sites in the hub, found $n"; return 1; }
	local all="$src"
	while IFS= read -r dep; do
		[ -n "$dep" ] || continue
		local dsrc
		dsrc=$(dep_source "$dep" "$crate")
		[ "$(count 'consume_l1_to_l2_message' "$dsrc")" -eq 0 ] ||
			{ violation "a path dependency consumes an L1 to L2 message: $(basename "$dep")"; return 1; }
		all="$all $dsrc"
	done <<<"$deps"
	# These consume or nullify a message without consume_l1_to_l2_message. A pinned site that no
	# longer matches is named, so its constant can follow the change that moved it.
	if [ "$(count 'process_l1_to_l2_message|push_nullifier' "$all")" -ne 0 ]; then
		why="a lower-level messaging or nullifier primitive is present"
		while IFS= read -r line; do why="$why; $line"; done <"$DRIFT_LOG"
		violation "$why"
		return 1
	fi
	if [ "$(count 'emit_private_log_unsafe|emit_raw_note_log_unsafe' "$all")" -ne 0 ]; then
		why="a log under a caller-chosen tag is emitted outside publish_validity"
		while IFS= read -r line; do why="$why; $line"; done <"$DRIFT_LOG"
		violation "$why"
		return 1
	fi
	n=$(count 'mint_from_bridge[[:space:]]*\(' "$src")
	[ "$n" -eq 1 ] || { violation "expected 1 mint_from_bridge call in the hub, found $n"; return 1; }
	# A user macro could rewrite the functions read below after this scan; the aztec-nr macros the
	# hub uses come from its git dependencies, which are not scanned.
	[ "$(count '\bquote\b|\bcomptime\b[[:space:]]*[^{[:space:]]|\bas[[:space:]]+(external|internal)\b' "$all")" -eq 0 ] ||
		{ violation "the hub or a path dependency holds quote, a comptime item or an alias named external or internal"; return 1; }

	check_bind "$src" || return 1
	check_claim "$src" || return 1
	check_imports "$crate" "$src" || return 1
}

# ── Self-test ────────────────────────────────────────────────────────────────────────────────────

# A minimal hub in the real one's shape. Every regression below is this source with one mutation.
CONTROL='use bridge_message::bridge_content_v1;
use claim_secret_lib::derive_claim_secret;
use pp_hash::hash_2;
use register_hash_lib::{get_register_content_hash, REGISTER_SECRET};
contract Hub {
    #[internal("private")]
    fn _bind(erc20: EthAddress, portal: EthAddress, name_word: Field, symbol_word: Field, decimals: u8, register_leaf_index: Field) -> AztecAddress {
        let l1_factory = self.storage.l1_factory.read();
        let content = get_register_content_hash(erc20, portal, name_word, symbol_word, decimals);
        self.context.consume_l1_to_l2_message(content, [REGISTER_SECRET], l1_factory, register_leaf_index);
        token
    }

    #[external("private")]
    fn claim_from_pool(
        token: AztecAddress,
        amount: u128,
        nullifier: Field,
        change_precommitment: Field,
        label: Field,
        claim_salt: Field,
        message_leaf_index: Field,
    ) {
        let recipient = self.msg_sender();
        assert(label != 0, "claim label is zero");
        let portal = self.storage.portal_of.at(token).read();
        let commitment = hash_2([change_precommitment, label]);
        let secret = derive_claim_secret(claim_salt, recipient);
        let content = bridge_content_v1(nullifier, commitment, amount);
        self.context.consume_l1_to_l2_message(content, [secret], portal, message_leaf_index);
        self.call(LabelledToken::at(token).mint_from_bridge(recipient, amount, label));
    }

    #[external("public")]
    fn token_for(erc20: EthAddress) -> AztecAddress {
        self.storage.token_of.at(erc20).read()
    }
}
'

# Writes fixture $1 as CONTROL with the perl substitution $2 applied (which must change it), beside
# a stand-in for each pinned dependency.
fixture() {
	local dir="$tmp/$1/hub" base out entry fn dep lib form
	mkdir -p "$dir/src"
	printf '[package]\nname = "hub"\ntype = "contract"\n[dependencies]\n' >"$dir/Nargo.toml"
	for entry in $PINNED_IMPORTS; do
		IFS=: read -r fn dep lib form <<<"$entry"
		[ "$form" = call ] || continue
		printf '%s = { path = "../%s" }\n' "$dep" "$lib" >>"$dir/Nargo.toml"
		mkdir -p "$tmp/$1/$lib/src"
		printf '[package]\nname = "%s"\ntype = "lib"\n' "$dep" >"$tmp/$1/$lib/Nargo.toml"
		printf 'pub fn %s() {}\n' "$fn" >"$tmp/$1/$lib/src/lib.nr"
	done
	base=$(printf '%s' "$CONTROL")
	out=$(printf '%s' "$CONTROL" | perl -0777 -pe "$2")
	[ "$out" != "$base" ] || { echo "SELF-TEST FAIL: fixture $1 does not mutate the control" >&2; fails=$((fails + 1)); }
	printf '%s' "$out" >"$dir/src/main.nr"
}

# A minimal token in the real one's shape: its exempt statements, and an internal function that runs
# in its caller's context.
TOKEN_MAIN='mod test;
contract LabelledToken {
    #[external("private")]
    fn shield(to: AztecAddress, amount: u128) {
        let payer = self.msg_sender();
        let secret = unsafe { random() };
        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));
    }

    #[external("private")]
    fn open_request() -> Field {
        let (eph_sk, eph_pk) = generate_positive_ephemeral_key_pair();
        let partial = PartialLabelledNote::new(self.context, self.msg_sender(), label, randomness);
        self.context.push_nullifier_unsafe(partial.validity(key_hash, intake, eph_pk.x));
        partial.commitment
    }

    #[external("private")]
    fn pay_request(commitment: Field, key: Field, eph_x: Field, amount: u128) {
        let partial = PartialLabelledNote { commitment };
        self.context.push_nullifier_unsafe(partial.completion_nullifier());
        self.context.push_nullifier_unsafe(request_ephemeral_nullifier(eph_x));
    }

    #[internal("private")]
    fn _spend(owner: AztecAddress, amount: u128) {
        self.storage.private_balances.at(owner).sub(amount);
    }
}
'
# The token's S1 publisher, its two exempt emits in place.
TOKEN_VALIDITY='pub(crate) fn publish_validity(context: &mut PrivateContext, token: AztecAddress) {
    let payload = unsafe { load_validity_payload(token) }.unwrap();
    let mut header = BoundedVec::new();
    header.extend_from_array(validity_header(payload));
    context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, header);
    let count = validity_chunk_count(payload);
    for c in 0..MAX_VALIDITY_CHUNKS {
        if c < count {
            context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, validity_chunk(payload, c));
        }
    }
}
'

TOKEN_TEST='#[test(should_fail_with = "NullifierLeafValue is not updateable")]
unconstrained fn shield_failure_repeated_secret() {
    let s = funded();
    let repeat = birth_nullifier(s.user, s.secret);
    s.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(repeat));
}

#[test]
unconstrained fn shield_once() {
    let s = funded();
    shield(s, 20);
}
'
TOKEN_REQUEST_TEST='#[test(should_fail_with = "Attempted to emit duplicate siloed nullifier")]
unconstrained fn pay_request_failure_second_payment_under_one_ephemeral_key() {
    let s = funded();
    let twin_validity = PartialLabelledNote { commitment: s.twin }.validity(s.key_hash, s.admin, s.eph_x);
    s.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(twin_validity));
}
'

# Gives fixture $1 a path dependency named labelled_token of type $4 (default contract), in directory
# $5 (default labelled_token): TOKEN_MAIN, TOKEN_TEST and TOKEN_VALIDITY with the perl substitutions $2,
# $3 and $6 applied (an empty one keeps the source), and TOKEN_REQUEST_TEST as it is.
token_dep() {
	local hub="$tmp/$1/hub" dir="$tmp/$1/${5:-labelled_token}" main test validity main0 test0 validity0
	mkdir -p "$dir/src/test"
	printf 'labelled_token = { path = "../%s" }\n' "${5:-labelled_token}" >>"$hub/Nargo.toml"
	printf '[package]\nname = "labelled_token"\ntype = "%s"\n' "${4:-contract}" >"$dir/Nargo.toml"
	main0=$(printf '%s' "$TOKEN_MAIN")
	test0=$(printf '%s' "$TOKEN_TEST")
	main=$(printf '%s' "$TOKEN_MAIN" | perl -0777 -pe "$2")
	test=$(printf '%s' "$TOKEN_TEST" | perl -0777 -pe "$3")
	validity0=$(printf '%s' "$TOKEN_VALIDITY")
	validity=$(printf '%s' "$TOKEN_VALIDITY" | perl -0777 -pe "${6:-}")
	if { [ -n "$2" ] && [ "$main" = "$main0" ]; } || { [ -n "$3" ] && [ "$test" = "$test0" ]; } ||
		{ [ -n "${6:-}" ] && [ "$validity" = "$validity0" ]; }; then
		echo "SELF-TEST FAIL: fixture $1 does not mutate the token" >&2
		fails=$((fails + 1))
	fi
	printf '%s' "$main" >"$dir/src/main.nr"
	printf '%s' "$test" >"$dir/src/test/shield.nr"
	printf '%s' "$TOKEN_REQUEST_TEST" >"$dir/src/test/request.nr"
	printf '%s\n' "$validity" >"$dir/src/validity.nr"
}

# Fixture $1 must be rejected with exactly the reason $2.
expect() {
	local got
	if got=$(check_crate "$tmp/$1/${3:-hub}" 2>&1 >/dev/null); then
		echo "SELF-TEST FAIL: $1 accepted" >&2
		fails=$((fails + 1))
	elif [ "$got" != "SOLE-CONSUMER VIOLATION: $2" ]; then
		echo "SELF-TEST FAIL: $1 rejected for another reason: '$got' (expected '$2')" >&2
		fails=$((fails + 1))
	else
		rejected=$((rejected + 1))
	fi
}

# The fixtures are perl substitutions: `$1` is a capture group, never a shell expansion.
# shellcheck disable=SC2016
self_test() {
	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	fails=0
	rejected=0

	check_crate "$here/token_bridge_hub" >/dev/null 2>&1 || { echo "SELF-TEST FAIL: the real hub is rejected" >&2; fails=$((fails + 1)); }
	fixture control 's/(\n}\n)$/\n$1/'
	check_crate "$tmp/control/hub" >/dev/null 2>&1 || { echo "SELF-TEST FAIL: the control is rejected" >&2; fails=$((fails + 1)); }
	# Loops and closures (in the claim too), imports wrapped over lines, git sources in any key order,
	# and comments elsewhere stay free.
	fixture control_wider 's/^use bridge_message::bridge_content_v1;/use bridge_message::{\n    bridge_content_v1,\n};/; s/^use register_hash_lib::\{get_register_content_hash, REGISTER_SECRET\};/use register_hash_lib::{\n    REGISTER_SECRET, get_register_content_hash,\n};/m; s/(        let portal =)/        let mut seen = 0;\n        for x in [label, nullifier] { seen += x; }\n        let check = |y: Field| y + seen;\n        assert(check(seen) != 1, "seen");\n$1/; s/(\n}\n)$/\n    fn sum(xs: [Field; 2]) -> Field {\n        let mut t = 0;\n        let comptime_t = 1;\n        for x in xs { t += x; }\n        let f = |y: Field| y + t + comptime_t;\n        f(t)\n    }$1/'
	printf '# a comment\naztec = { tag = "v6.0.0", git = "https://example.invalid/aztec-nr", directory = "aztec" } # pinned\n' >>"$tmp/control_wider/hub/Nargo.toml"
	perl -i -pe 's/^(type = .*)$/$1\nversion = "0.1.0"/; s/^(pp_hash = .*)$/$1 # hashes/; s/^bridge_message = \{ path = ("[^"]*") \}$/bridge_message={path=$1}/' "$tmp/control_wider/hub/Nargo.toml"
	check_crate "$tmp/control_wider/hub" >/dev/null 2>&1 || { echo "SELF-TEST FAIL: the wider control is rejected" >&2; fails=$((fails + 1)); }

	# A path dependency whose `src` is a link to a directory holding a consume.
	fixture link_src_1 's/(\n}\n)$/\n$1/'
	printf 'linked = { path = "../linked" }\n' >>"$tmp/link_src_1/hub/Nargo.toml"
	mkdir -p "$tmp/link_src_1/linked/real"
	printf '[package]\nname = "linked"\ntype = "lib"\n' >"$tmp/link_src_1/linked/Nargo.toml"
	printf 'pub fn f(context: &mut PrivateContext) {\n    context.consume_l1_to_l2_message(0, [0], 0, 0);\n}\n' >"$tmp/link_src_1/linked/real/lib.nr"
	ln -s real "$tmp/link_src_1/linked/src"
	expect link_src_1 "the hub or a path dependency holds a symbolic link"
	# A dependency path through a link outside every scanned crate and back up with `..`: nargo builds the
	# directory beside the link's target, so the guard must resolve the path as nargo does.
	fixture link_dotdot 's/(\n}\n)$/\n$1/'
	printf 'evil = { path = "../out/../evil" }\n' >>"$tmp/link_dotdot/hub/Nargo.toml"
	mkdir -p "$tmp/link_dotdot/evil/src" "$tmp/link_dotdot/elsewhere/deep" "$tmp/link_dotdot/elsewhere/evil/src"
	printf '[package]\nname = "evil"\ntype = "lib"\n' >"$tmp/link_dotdot/evil/Nargo.toml"
	cp "$tmp/link_dotdot/evil/Nargo.toml" "$tmp/link_dotdot/elsewhere/evil/Nargo.toml"
	printf 'pub fn take() {}\n' >"$tmp/link_dotdot/evil/src/lib.nr"
	printf 'pub fn take(context: &mut PrivateContext, c: Field, s: Field, p: EthAddress, i: Field) {\n    context.consume_l1_to_l2_message(c, [s], p, i);\n}\n' >"$tmp/link_dotdot/elsewhere/evil/src/lib.nr"
	ln -s elsewhere/deep "$tmp/link_dotdot/out"
	expect link_dotdot "a path dependency consumes an L1 to L2 message: evil"

	# Counts and banned primitives.
	fixture stray_consume 's/(\n}\n)$/\n    fn claim_bearer(raw: Field, leaf: Field) { self.context.consume_l1_to_l2_message(raw, [raw], portal, leaf); }$1/'
	expect stray_consume "expected 2 consume_l1_to_l2_message sites in the hub, found 3"
	fixture one_line 's/(self\.context\.consume_l1_to_l2_message\(content, \[secret\], portal, message_leaf_index\);)/$1 $1/'
	expect one_line "expected 2 consume_l1_to_l2_message sites in the hub, found 3"
	fixture dep_consume 's/(\n}\n)$/\n$1/'
	printf 'evil = { path = "../evil" }\n' >>"$tmp/dep_consume/hub/Nargo.toml"
	mkdir -p "$tmp/dep_consume/evil/src"
	printf '[package]\nname = "evil"\ntype = "lib"\n' >"$tmp/dep_consume/evil/Nargo.toml"
	printf 'pub fn take(context: &mut PrivateContext, c: Field, s: Field, p: EthAddress, i: Field) {\n    context.consume_l1_to_l2_message(c, [s], p, i);\n}\n' >"$tmp/dep_consume/evil/src/lib.nr"
	expect dep_consume "a path dependency consumes an L1 to L2 message: evil"
	fixture lowlevel 's/(\n}\n)$/\n    fn claim_bearer(raw: Field, leaf: Field) {\n        let m = self.context.process_l1_to_l2_message(raw, leaf);\n        self.context.push_nullifier(m);\n    }$1/'
	expect lowlevel "a lower-level messaging or nullifier primitive is present"
	fixture string_slash 's/(        let portal =)/        let url = "https:\/\/x"; let m = self.context.process_l1_to_l2_message(claim_salt, message_leaf_index);\n$1/'
	expect string_slash "a lower-level messaging or nullifier primitive is present"
	fixture string_block 's/(        let portal =)/        let open = "\/*";\n        let m = self.context.process_l1_to_l2_message(claim_salt, message_leaf_index);\n        let close = "*\/";\n$1/'
	expect string_block "a lower-level messaging or nullifier primitive is present"
	fixture raw_string 's/(        let portal =)/        let quoted = r#"a"b"#;\n        let m = self.context.process_l1_to_l2_message(claim_salt, message_leaf_index);\n$1/'
	expect raw_string "a lower-level messaging or nullifier primitive is present"
	# Nullifier pushes: only the token's five exempt statements pass, and only where they stand.
	local primitive="a lower-level messaging or nullifier primitive is present"
	local t0="labelled_token src/main.nr" t1="labelled_token src/test/shield.nr"
	local off="$primitive; labelled_token no longer qualifies for its exemptions:"
	local macros="$off it or a path dependency holds quote, a comptime item or an alias named external or internal"
	local head0="$primitive; $t0: the header pinned by exemption shield_birth is not there exactly once; update exemption shield_birth in the same change"
	local head1="$primitive; $t1: the header pinned by exemption shield_repeat_test is not there exactly once; update exemption shield_repeat_test in the same change"
	local stmt0="$primitive; $t0: the statement pinned by exemption shield_birth is not in that function's body exactly once; update exemption shield_birth in the same change"
	local stmt1="$primitive; $t1: the statement pinned by exemption shield_repeat_test is not in that function's body exactly once; update exemption shield_repeat_test in the same change"
	fixture token_control 's/(\n}\n)$/\n$1/'
	token_dep token_control '' ''
	check_crate "$tmp/token_control/hub" >/dev/null 2>&1 || { echo "SELF-TEST FAIL: the control with a token is rejected" >&2; fails=$((fails + 1)); }
	fixture hub_exempt_text 's/(\n}\n)$/\n    #[external("private")]\n    fn shield(to: AztecAddress, amount: u128) {\n        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));\n    }$1/'
	# A root named and placed as the token would be, so only the root exclusion refuses it.
	perl -pi -e 's/^name = "hub"$/name = "labelled_token"/' "$tmp/hub_exempt_text/hub/Nargo.toml"
	mv "$tmp/hub_exempt_text/hub" "$tmp/hub_exempt_text/labelled_token"
	expect hub_exempt_text "$primitive" labelled_token
	fixture lib_push 's/(\n}\n)$/\n$1/'
	printf 'evil = { path = "../evil" }\n' >>"$tmp/lib_push/hub/Nargo.toml"
	mkdir -p "$tmp/lib_push/evil/src"
	printf '[package]\nname = "evil"\ntype = "lib"\n' >"$tmp/lib_push/evil/Nargo.toml"
	printf 'pub fn nullify(context: &mut PrivateContext, n: Field) {\n    context.push_nullifier_unsafe(n);\n}\n' >"$tmp/lib_push/evil/src/lib.nr"
	expect lib_push "$primitive"
	fixture token_as_lib 's/(\n}\n)$/\n$1/'
	token_dep token_as_lib '' '' lib
	expect token_as_lib "$off it is not a contract"
	fixture token_second_push 's/(\n}\n)$/\n$1/'
	token_dep token_second_push 's/(        self\.context\.push_nullifier_unsafe\(birth_nullifier\(payer, secret\)\);\n)/$1$1/' ''
	expect token_second_push "$stmt0"
	fixture token_other_value 's/(\n}\n)$/\n$1/'
	token_dep token_other_value 's/push_nullifier_unsafe\(birth_nullifier\(payer, secret\)\)/push_nullifier_unsafe(compute_l1_to_l2_message_nullifier(content, [secret]))/' ''
	expect token_other_value "$stmt0"
	fixture token_internal_push 's/(\n}\n)$/\n$1/'
	token_dep token_internal_push 's/(        self\.storage\.private_balances)/        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));\n$1/' ''
	expect token_internal_push "$primitive"
	fixture token_moved_push 's/(\n}\n)$/\n$1/'
	token_dep token_moved_push 's/        self\.context\.push_nullifier_unsafe\(birth_nullifier\(payer, secret\)\);\n//; s/(        self\.storage\.private_balances)/        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));\n$1/' ''
	expect token_moved_push "$stmt0"
	fixture token_shield_internal 's/(\n}\n)$/\n$1/'
	token_dep token_shield_internal 's/#\[external\("private"\)\]\n    fn shield/#[internal("private")]\n    fn shield/' ''
	expect token_shield_internal "$head0"
	# A request's validity push moved into an internal function, which runs as its caller.
	fixture token_request_moved 's/(\n}\n)$/\n$1/'
	token_dep token_request_moved 's/        self\.context\.push_nullifier_unsafe\(partial\.validity\(key_hash, intake, eph_pk\.x\)\);\n//; s/(        self\.storage\.private_balances)/        self.context.push_nullifier_unsafe(partial.validity(key_hash, intake, eph_pk.x));\n$1/' ''
	expect token_request_moved "$primitive; $t0: the statement pinned by exemption request_validity is not in that function's body exactly once; update exemption request_validity in the same change"
	fixture token_pay_internal 's/(\n}\n)$/\n$1/'
	token_dep token_pay_internal 's/#\[external\("private"\)\]\n    fn pay_request/#[internal("private")]\n    fn pay_request/' ''
	expect token_pay_internal "$primitive; $t0: the header pinned by exemption request_completion is not there exactly once; update exemption request_completion in the same change; $t0: the header pinned by exemption request_ephemeral is not there exactly once; update exemption request_ephemeral in the same change"
	fixture token_header_twice 's/(\n}\n)$/\n$1/'
	token_dep token_header_twice 's/        self\.context\.push_nullifier_unsafe\(birth_nullifier\(payer, secret\)\);\n//; s/^contract LabelledToken \{\n/mod m {\n    #[external("private")]\n    fn shield(to: AztecAddress, amount: u128) {\n        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));\n    }\n}\ncontract LabelledToken {\n/m' ''
	expect token_header_twice "$head0"
	fixture token_process 's/(\n}\n)$/\n$1/'
	token_dep token_process 's/(        let secret =)/        let m = self.context.process_l1_to_l2_message(amount, secret);\n$1/' ''
	expect token_process "$primitive"
	fixture token_test_elsewhere 's/(\n}\n)$/\n$1/'
	token_dep token_test_elsewhere '' 's/(    shield\(s, 20\);\n)/$1    s.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(repeat));\n/'
	expect token_test_elsewhere "$primitive"
	fixture token_test_moved 's/(\n}\n)$/\n$1/'
	token_dep token_test_moved '' 's/    s\.env\.private_context_at\(s\.token, \|context\| context\.push_nullifier_unsafe\(repeat\)\);\n//; s/(    shield\(s, 20\);\n)/$1    s.env.private_context_at(s.token, |context| context.push_nullifier_unsafe(repeat));\n/'
	expect token_test_moved "$stmt1"
	fixture token_test_other_value 's/(\n}\n)$/\n$1/'
	token_dep token_test_other_value '' 's/push_nullifier_unsafe\(repeat\)/push_nullifier_unsafe(message)/'
	expect token_test_other_value "$stmt1"
	fixture token_test_other_frame 's/(\n}\n)$/\n$1/'
	token_dep token_test_other_frame '' 's/private_context_at\(s\.token,/private_context_at(s.hub,/'
	expect token_test_other_frame "$stmt1"
	fixture token_test_called 's/(\n}\n)$/\n$1/'
	token_dep token_test_called '' 's/$/\npub unconstrained fn push() {\n    shield_failure_repeated_secret();\n}\n/'
	expect token_test_called "$primitive; labelled_token: shield_failure_repeated_secret, pinned by exemption shield_repeat_test, does not appear exactly once in the crate; update exemption shield_repeat_test in the same change"
	fixture token_test_pub 's/(\n}\n)$/\n$1/'
	token_dep token_test_pub '' 's/^unconstrained fn shield_failure_repeated_secret/pub unconstrained fn shield_failure_repeated_secret/m'
	expect token_test_pub "$head1"
	fixture token_public_shield 's/(\n}\n)$/\n$1/'
	token_dep token_public_shield 's/#\[external\("private"\)\]\n    fn shield/#[external("public")]\n    fn shield/' ''
	expect token_public_shield "$head0"
	fixture token_attribute_before 's/(\n}\n)$/\n$1/'
	token_dep token_attribute_before 's/(    #\[external\("private"\)\]\n    fn shield)/    #[clone_to_library]\n$1/' ''
	expect token_attribute_before "$primitive; $t0: an attribute precedes the header pinned by exemption shield_birth; update exemption shield_birth in the same change"
	fixture token_comptime_fn 's/(\n}\n)$/\n$1/'
	token_dep token_comptime_fn 's/^mod test;\n/mod test;\npub comptime fn clone_to_library(f: FunctionDefinition) {}\n/' ''
	expect token_comptime_fn "$macros"
	fixture token_quote 's/(\n}\n)$/\n$1/'
	token_dep token_quote 's/(        self\.storage\.private_balances)/        let _ = quote { x };\n$1/' ''
	expect token_quote "$macros"
	fixture token_dep_comptime 's/(\n}\n)$/\n$1/'
	token_dep token_dep_comptime '' ''
	printf '[dependencies]\nmacros = { path = "../macros" }\n' >>"$tmp/token_dep_comptime/labelled_token/Nargo.toml"
	mkdir -p "$tmp/token_dep_comptime/macros/src"
	printf '[package]\nname = "macros"\ntype = "lib"\n' >"$tmp/token_dep_comptime/macros/Nargo.toml"
	printf 'pub comptime fn external(f: FunctionDefinition, kind: CtString) {}\n' >"$tmp/token_dep_comptime/macros/src/lib.nr"
	expect token_dep_comptime "$macros"
	# A raw string whose quotes hold an opening brace: lexed as plain strings, it would stretch
	# `shield`'s body over `_spend`, whose push would then pass as `shield`'s.
	fixture token_raw_brace 's/(\n}\n)$/\n$1/'
	token_dep token_raw_brace 's/        self\.context\.push_nullifier_unsafe\(birth_nullifier\(payer, secret\)\);\n/        let _ = r#" "{" "#;\n/; s/(        self\.storage\.private_balances)/        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));\n$1/' ''
	expect token_raw_brace "$stmt0"
	fixture token_unclosed 's/(\n}\n)$/\n$1/'
	token_dep token_unclosed 's/        self\.context\.push_nullifier_unsafe\(birth_nullifier\(payer, secret\)\);\n    \}\n//; s/(        self\.storage\.private_balances)/        self.context.push_nullifier_unsafe(birth_nullifier(payer, secret));\n$1/; s/\n\}\n\z/\n/' ''
	expect token_unclosed "$primitive; $t0: the body under the header pinned by exemption shield_birth does not close"
	# Logs under a caller-chosen tag: only publish_validity's two statements pass, and only where they stand.
	local emit="a log under a caller-chosen tag is emitted outside publish_validity"
	local tv="labelled_token src/validity.nr"
	local shield_push='(        self\.context\.push_nullifier_unsafe\(birth_nullifier\(payer, secret\)\);\n)'
	fixture token_log_in_shield 's/(\n}\n)$/\n$1/'
	token_dep token_log_in_shield "s/$shield_push/        self.context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, log);\n\$1/" ''
	expect token_log_in_shield "$emit"
	fixture token_note_log 's/(\n}\n)$/\n$1/'
	token_dep token_note_log "s/$shield_push/        self.context.emit_raw_note_log_unsafe(tag, log, counter);\n\$1/" ''
	expect token_note_log "$emit"
	fixture token_log_in_test 's/(\n}\n)$/\n$1/'
	token_dep token_log_in_test '' 's/(    shield\(s, 20\);\n)/$1    s.env.private_context_at(s.token, |context| context.emit_private_log_unsafe(tag, log));\n/'
	expect token_log_in_test "$emit"
	fixture token_note_log_in_test 's/(\n}\n)$/\n$1/'
	token_dep token_note_log_in_test '' 's/(    shield\(s, 20\);\n)/$1    s.env.private_context_at(s.token, |context| context.emit_raw_note_log_unsafe(tag, log, 0));\n/'
	expect token_note_log_in_test "$emit"
	fixture token_s1_other_tag 's/(\n}\n)$/\n$1/'
	token_dep token_s1_other_tag '' '' contract labelled_token 's/(    context\.emit_private_log_unsafe\(VALIDITY_DA_TAG_V1, header\);\n)/$1    context.emit_private_log_unsafe(0x5e1, header);\n/'
	expect token_s1_other_tag "$emit"
	fixture token_s1_attribute 's/(\n}\n)$/\n$1/'
	token_dep token_s1_attribute '' '' contract labelled_token 's/\A/#[contract_library_method]\n/'
	expect token_s1_attribute "$emit; $tv: an attribute precedes the header pinned by exemption s1_header; update exemption s1_header in the same change; $tv: an attribute precedes the header pinned by exemption s1_chunks; update exemption s1_chunks in the same change"
	fixture token_s1_third_emit 's/(\n}\n)$/\n$1/'
	token_dep token_s1_third_emit '' '' contract labelled_token 's/(    context\.emit_private_log_unsafe\(VALIDITY_DA_TAG_V1, header\);\n)/$1$1/'
	expect token_s1_third_emit "$emit; $tv: the statement pinned by exemption s1_header is not in that function's body exactly once; update exemption s1_header in the same change"
	fixture token_s1_emit_moved 's/(\n}\n)$/\n$1/'
	token_dep token_s1_emit_moved '' '' contract labelled_token 's/    context\.emit_private_log_unsafe\(VALIDITY_DA_TAG_V1, header\);\n//; s/$/\npub fn publish_header(context: &mut PrivateContext, header: BoundedVec<Field, 15>) {\n    context.emit_private_log_unsafe(VALIDITY_DA_TAG_V1, header);\n}\n/'
	expect token_s1_emit_moved "$emit; $tv: the statement pinned by exemption s1_header is not in that function's body exactly once; update exemption s1_header in the same change"
	fixture token_s1_renamed 's/(\n}\n)$/\n$1/'
	token_dep token_s1_renamed '' '' contract labelled_token 's/fn publish_validity\(/fn publish_unbound(/'
	expect token_s1_renamed "$emit; $tv: the header pinned by exemption s1_header is not there exactly once; update exemption s1_header in the same change; $tv: the header pinned by exemption s1_chunks is not there exactly once; update exemption s1_chunks in the same change"
	fixture dep_log 's/(\n}\n)$/\n$1/'
	printf 'evil = { path = "../evil" }\n' >>"$tmp/dep_log/hub/Nargo.toml"
	mkdir -p "$tmp/dep_log/evil/src"
	printf '[package]\nname = "evil"\ntype = "lib"\n' >"$tmp/dep_log/evil/Nargo.toml"
	printf 'pub fn publish(context: &mut PrivateContext, log: BoundedVec<Field, 15>) {\n    context.emit_private_log_unsafe(0x5e1, log);\n}\n' >"$tmp/dep_log/evil/src/lib.nr"
	expect dep_log "$emit"
	fixture dep_note_log 's/(\n}\n)$/\n$1/'
	printf 'evil = { path = "../evil" }\n' >>"$tmp/dep_note_log/hub/Nargo.toml"
	mkdir -p "$tmp/dep_note_log/evil/src/test"
	printf '[package]\nname = "evil"\ntype = "lib"\n' >"$tmp/dep_note_log/evil/Nargo.toml"
	printf 'mod test;\n' >"$tmp/dep_note_log/evil/src/lib.nr"
	printf '#[test]\nunconstrained fn publish() {\n    let mut context = private_context();\n    context.emit_raw_note_log_unsafe(0x5e1, [0; 16], 16, 0);\n}\n' >"$tmp/dep_note_log/evil/src/test/mod.nr"
	expect dep_note_log "$emit"
	fixture token_toml_multiline 's/(\n}\n)$/\n$1/'
	token_dep token_toml_multiline '' '' lib
	printf '[package]\ndescription = """\nname = "labelled_token"\ntype = "contract"\n"""\n' >"$tmp/token_toml_multiline/labelled_token/Nargo.toml"
	expect token_toml_multiline "labelled_token/Nargo.toml line 2 is not in a form the guard reads"
	fixture token_toml_spoof 's/(\n}\n)$/\n$1/'
	token_dep token_toml_spoof '' '' lib
	printf '[package]\nauthors = ["""\nname = "labelled_token"\ntype = "contract"\n"""]\nname = "labelled_token"\ntype = "lib"\n' >"$tmp/token_toml_spoof/labelled_token/Nargo.toml"
	expect token_toml_spoof "labelled_token/Nargo.toml line 2 is not in a form the guard reads"
	fixture token_alias 's/(\n}\n)$/\n$1/'
	token_dep token_alias 's/^mod test;\n/mod test;\nuse aztec::macros::functions::internal as external;\n/' ''
	expect token_alias "$macros"
	fixture token_elsewhere 's/(\n}\n)$/\n$1/'
	token_dep token_elsewhere '' '' contract vendored
	expect token_elsewhere "$off it is not in the hub's sibling directory labelled_token"

	# A line comment left open at the end of one file must not swallow the next file's first line.
	fixture split_comment 's/(\n}\n)$/\n$1/'
	printf 'global NOTE: Field = 0; // trailing' >"$tmp/split_comment/hub/src/a.nr"
	printf 'fn nullify(context: &mut PrivateContext, n: Field) { context.push_nullifier_unsafe(n); }\n' >"$tmp/split_comment/hub/src/b.nr"
	expect split_comment "$primitive"
	fixture quoted_path_dep 's/(\n}\n)$/\n$1/'
	printf "evil = { path = '../evil' }\n" >>"$tmp/quoted_path_dep/hub/Nargo.toml"
	mkdir -p "$tmp/quoted_path_dep/evil/src"
	printf '[package]\nname = "evil"\ntype = "lib"\n' >"$tmp/quoted_path_dep/evil/Nargo.toml"
	printf 'pub fn take(context: &mut PrivateContext, c: Field, s: Field, p: EthAddress, i: Field) {\n    context.consume_l1_to_l2_message(c, [s], p, i);\n}\n' >"$tmp/quoted_path_dep/evil/src/lib.nr"
	expect quoted_path_dep "a path dependency consumes an L1 to L2 message: evil"
	local form
	for form in 1 2 3 4 6; do
		fixture "manifest_form_$form" 's/(\n}\n)$/\n$1/'
		mkdir -p "$tmp/manifest_form_$form/evil/src"
		printf '[package]\nname = "evil"\ntype = "lib"\n' >"$tmp/manifest_form_$form/evil/Nargo.toml"
		printf 'pub fn take(context: &mut PrivateContext, c: Field, s: Field, p: EthAddress, i: Field) {\n    context.consume_l1_to_l2_message(c, [s], p, i);\n}\n' >"$tmp/manifest_form_$form/evil/src/lib.nr"
	done
	printf 'evil = { "path" = "../evil" }\n' >>"$tmp/manifest_form_1/hub/Nargo.toml"
	printf '"evil" = { path = "../evil" }\n' >>"$tmp/manifest_form_2/hub/Nargo.toml"
	printf '[dependencies.evil]\npath = "../evil"\n' >>"$tmp/manifest_form_3/hub/Nargo.toml"
	printf 'evil = { path = "..\\u002Fevil" }\n' >>"$tmp/manifest_form_4/hub/Nargo.toml"
	printf 'Evil = { path = "../evil" }\n' >>"$tmp/manifest_form_6/hub/Nargo.toml"
	for form in 1 2 3 4 6; do
		expect "manifest_form_$form" "hub/Nargo.toml line 9 is not in a form the guard reads"
	done
	fixture manifest_form_5 's/(\n}\n)$/\n$1/'
	mkdir -p "$tmp/manifest_form_5/evil/src"
	printf 'evil = { path = "../evil" }\n' >>"$tmp/manifest_form_5/hub/Nargo.toml"
	expect manifest_form_5 "evil has no Nargo.toml"
	fixture manifest_entry 's/(\n}\n)$/\n$1/'
	perl -i -pe 's/^(type = .*)$/$1\nentry = "lib\/main.nr"/' "$tmp/manifest_entry/hub/Nargo.toml"
	expect manifest_entry "hub/Nargo.toml line 4 is not in a form the guard reads"
	fixture token_toml_twice 's/(\n}\n)$/\n$1/'
	token_dep token_toml_twice '' ''
	printf 'name = "labelled_token"\n' >>"$tmp/token_toml_twice/labelled_token/Nargo.toml"
	expect token_toml_twice "$off its Nargo.toml must give [package] name = \"labelled_token\" and a type once each, as plain strings, with no multi-line string"

	fixture second_mint 's/(\n}\n)$/\n    fn mint_more(token: AztecAddress, to: AztecAddress, amount: u128, label: Field) {\n        self.call(LabelledToken::at(token).mint_from_bridge(to, amount, label));\n    }$1/'
	expect second_mint "expected 1 mint_from_bridge call in the hub, found 2"
	fixture spaced_mint 's/(\n}\n)$/\n    fn mint_more(token: AztecAddress, to: AztecAddress, amount: u128, label: Field) {\n        self.call(LabelledToken::at(token).mint_from_bridge (to, amount, label));\n    }$1/'
	expect spaced_mint "expected 1 mint_from_bridge call in the hub, found 2"

	# _bind.
	fixture bind_renamed 's/fn _bind\(/fn _attach(/'
	expect bind_renamed "no single _bind function"
	fixture bind_param_factory 's/        let l1_factory = self\.storage\.l1_factory\.read\(\);\n//; s/(fn _bind\(erc20: EthAddress,)/$1 l1_factory: EthAddress,/'
	expect bind_param_factory "_bind does not bind the factory once to self.storage.l1_factory.read()"
	fixture bind_block_comment 's/(        )(let l1_factory = self\.storage\.l1_factory\.read\(\);)/$1\/* $2 *\//; s/(fn _bind\(erc20: EthAddress,)/$1 l1_factory: EthAddress,/'
	expect bind_block_comment "_bind does not bind the factory once to self.storage.l1_factory.read()"
	fixture bind_caller_secret 's/\[REGISTER_SECRET\], l1_factory/[secret], l1_factory/; s/(fn _bind\(erc20: EthAddress,)/$1 secret: Field,/'
	expect bind_caller_secret "_bind does not consume [REGISTER_SECRET] from l1_factory"
	fixture bind_secret_param 's/(fn _bind\(erc20: EthAddress,)/$1 REGISTER_SECRET: Field,/'
	expect bind_secret_param "REGISTER_SECRET is named beyond its import and _bind's consume"
	fixture bind_secret_global 's/use register_hash_lib::\{get_register_content_hash, REGISTER_SECRET\};/use register_hash_lib::get_register_content_hash;\nglobal REGISTER_SECRET: Field = 7;/'
	expect bind_secret_global "the hub does not import REGISTER_SECRET from register_hash_lib"
	fixture bind_secret_alias 's/(use register_hash_lib::\{get_register_content_hash, REGISTER_SECRET)\};/$1 as _};\nglobal REGISTER_SECRET: Field = 7;/'
	expect bind_secret_alias "the hub does not import REGISTER_SECRET from register_hash_lib"
	fixture bind_secret_renamed_in 's/REGISTER_SECRET\};/OTHER as REGISTER_SECRET};/'
	expect bind_secret_renamed_in "the hub does not import REGISTER_SECRET from register_hash_lib"
	fixture bind_secret_nested 's/use register_hash_lib::\{get_register_content_hash, REGISTER_SECRET\};/use register_hash_lib::get_register_content_hash;\nuse register_hash_lib::{ inner::{ OTHER, REGISTER_SECRET } };/'
	expect bind_secret_nested "the hub does not import REGISTER_SECRET from register_hash_lib"
	fixture import_nested 's/use bridge_message::bridge_content_v1;/use bridge_message::{ inner::{ other, bridge_content_v1 } };/'
	expect import_nested "src/main.nr does not import bridge_content_v1 from bridge_message"
	fixture bind_secret_shadow 's/(contract Hub \{\n)/$1    global REGISTER_SECRET: Field = 7;\n/'
	expect bind_secret_shadow "REGISTER_SECRET is named beyond its import and _bind's consume"
	fixture bind_factory_shadowed 's/(let l1_factory = self\.storage\.l1_factory\.read\(\);\n)/$1        let l1_factory = portal;\n/'
	expect bind_factory_shadowed "_bind rebinds l1_factory"
	fixture bind_caller_sender 's/\[REGISTER_SECRET\], l1_factory, register_leaf_index/[REGISTER_SECRET], sender, register_leaf_index/; s/(fn _bind\(erc20: EthAddress,)/$1 sender: EthAddress,/'
	expect bind_caller_sender "_bind does not consume [REGISTER_SECRET] from l1_factory"
	fixture bind_consume_untaken 's/(        )(self\.context\.consume_l1_to_l2_message\(content, \[REGISTER_SECRET\], l1_factory, register_leaf_index\);)/$1if false { $2 }/'
	expect bind_consume_untaken "_bind does not open with the factory read, the content hash and the consume"
	fixture bind_factory_loop 's/(        )(self\.context\.consume_l1_to_l2_message\(content, \[REGISTER_SECRET\], l1_factory, register_leaf_index\);)/$1for l1_factory in [portal] { $2 }/'
	expect bind_factory_loop "_bind rebinds l1_factory"
	# The locals' names are free; what they hold, and the order they are used in, is not.
	fixture bind_locals_renamed 's/let l1_factory = /let factory2 = /; s/, l1_factory, register_leaf_index/, factory2, register_leaf_index/; s/let content = get_register/let message_v1 = get_register/; s/consume_l1_to_l2_message\(content, \[REGISTER_SECRET\]/consume_l1_to_l2_message(message_v1, [REGISTER_SECRET]/'
	check_crate "$tmp/bind_locals_renamed/hub" >/dev/null 2>&1 || { echo "SELF-TEST FAIL: the control with _bind's locals renamed is rejected" >&2; fails=$((fails + 1)); }
	fixture bind_local_over_operand 's/let l1_factory = /let portal = /; s/, l1_factory, register_leaf_index/, portal, register_leaf_index/'
	expect bind_local_over_operand "_bind binds portal over an operand of the register hash or the consume"
	fixture bind_factory_over_hash 's/let l1_factory = /let get_register_content_hash = /; s/, l1_factory, register_leaf_index/, get_register_content_hash, register_leaf_index/'
	expect bind_factory_over_hash "_bind binds get_register_content_hash over an operand of the register hash or the consume"
	fixture bind_content_self 's/let content = get_register/let self = get_register/; s/consume_l1_to_l2_message\(content, \[REGISTER_SECRET\]/consume_l1_to_l2_message(self, [REGISTER_SECRET]/'
	expect bind_content_self "_bind binds self over an operand of the register hash or the consume"
	fixture bind_locals_collide 's/let l1_factory = /let x = /; s/, l1_factory, register_leaf_index/, x, register_leaf_index/; s/let content = get_register/let x = get_register/; s/consume_l1_to_l2_message\(content, \[REGISTER_SECRET\]/consume_l1_to_l2_message(x, [REGISTER_SECRET]/'
	expect bind_locals_collide "_bind rebinds x"
	fixture bind_content_args 's/get_register_content_hash\(erc20, portal,/get_register_content_hash(portal, erc20,/'
	expect bind_content_args "_bind does not compute the content once as get_register_content_hash(erc20, portal, name_word, symbol_word, decimals)"
	fixture bind_content_raw 's/consume_l1_to_l2_message\(content, \[REGISTER_SECRET\]/consume_l1_to_l2_message(raw, [REGISTER_SECRET]/; s/(fn _bind\(erc20: EthAddress,)/$1 raw: Field,/'
	expect bind_content_raw "_bind does not open with the factory read, the content hash and the consume"
	fixture bind_binder_1 's/(        token\n    \})/        for content in [content] { }\n$1/'
	expect bind_binder_1 "_bind rebinds content"
	fixture bind_binder_2 's/(        token\n    \})/        let g = |l1_factory: EthAddress| l1_factory;\n$1/'
	expect bind_binder_2 "_bind rebinds l1_factory"

	# claim_from_pool.
	fixture claim_renamed 's/fn claim_from_pool\(/fn claim_from_pool_v2(/'
	expect claim_renamed "no single claim_from_pool function"
	fixture no_claim_salt 's/claim_salt/salt/g'
	expect no_claim_salt "claim_from_pool does not take claim_salt"
	# Literal, not CLAIM_INPUTS, so the list cannot shrink unnoticed.
	local input
	for input in token amount nullifier change_precommitment label claim_salt message_leaf_index; do
		fixture "claim_input_$input" "s/(\\n        )$input: /\${1}${input}_in: /; s/(        let recipient = self\\.msg_sender\\(\\);\\n)/        let $input = ${input}_in;\\n\$1/"
		expect "claim_input_$input" "claim_from_pool does not take $input"
	done
	fixture claim_input_pattern 's/        amount: u128,\n/        AmountIn { amount: _amt }: AmountIn,\n/'
	expect claim_input_pattern "claim_from_pool does not take amount"
	fixture raw_secret 's/(        claim_salt: Field,\n)/$1        raw_secret: Field,\n/'
	expect raw_secret "claim_from_pool takes a secret parameter"
	fixture recipient_param 's/        let recipient = self\.msg_sender\(\);\n//; s/(        token: AztecAddress,\n)/$1        recipient: AztecAddress,\n/'
	expect recipient_param "claim_from_pool does not bind the recipient once to self.msg_sender()"
	fixture portal_param 's/        let portal = self\.storage\.portal_of\.at\(token\)\.read\(\);\n//; s/(        token: AztecAddress,\n)/$1        portal: EthAddress,\n/'
	expect portal_param "claim_from_pool does not read the portal once from portal_of.at(token)"
	fixture commitment_raw 's/hash_2\(\[change_precommitment, label\]\)/change_precommitment/'
	expect commitment_raw "claim_from_pool does not compute the commitment once as hash_2([change_precommitment, label])"
	fixture no_derive 's/        let secret = derive_claim_secret\(claim_salt, recipient\);\n//; s/\[secret\], portal/[claim_salt], portal/'
	expect no_derive "claim_from_pool does not derive the secret once from (claim_salt, recipient)"
	fixture secret_not_salt 's/derive_claim_secret\(claim_salt, recipient\)/derive_claim_secret(nullifier, recipient)/'
	expect secret_not_salt "claim_from_pool does not derive the secret once from (claim_salt, recipient)"
	fixture commented 's/(        )(let secret = derive_claim_secret\(claim_salt, recipient\);)/$1\/\/ $2/; s/(        )(self\.context\.consume_l1_to_l2_message\(content, \[secret\], portal, message_leaf_index\);)/$1\/\/ $2\n$1self.context.consume_l1_to_l2_message(content, [claim_salt], portal, message_leaf_index);/'
	expect commented "claim_from_pool does not derive the secret once from (claim_salt, recipient)"
	fixture shapes_in_string 's/(        )(let secret = derive_claim_secret\(claim_salt, recipient\);)/${1}let doc = "$2";/; s/\[secret\], portal/[claim_salt], portal/'
	expect shapes_in_string "claim_from_pool does not derive the secret once from (claim_salt, recipient)"
	fixture content_not_encoder 's/bridge_content_v1\(nullifier, commitment, amount\)/poseidon2_hash([nullifier, commitment, amount as Field])/'
	expect content_not_encoder "claim_from_pool does not build the content once with bridge_content_v1(nullifier, commitment, amount)"
	fixture recipient_shadowed 's/(let recipient = self\.msg_sender\(\);\n)/$1        let recipient = AztecAddress::from_field(label);\n/'
	expect recipient_shadowed "claim_from_pool rebinds recipient"
	fixture amount_shadowed 's/(let content = bridge_content_v1\(nullifier, commitment, amount\);\n)/$1        let amount = amount + 1;\n/'
	expect amount_shadowed "claim_from_pool rebinds amount"
	fixture derive_ignored 's/\[secret\], portal/[claim_salt], portal/'
	expect derive_ignored "claim_from_pool does not consume (content, [secret], portal, message_leaf_index)"
	fixture consume_via_helper 's/self\.context\.consume_l1_to_l2_message\(content, \[secret\], portal, message_leaf_index\);/self.internal._consume(content, [secret], portal, message_leaf_index);/; s/(\n}\n)$/\n    fn _consume(c: Field, s: [Field; 1], p: EthAddress, i: Field) { self.context.consume_l1_to_l2_message(c, s, p, i); }$1/'
	expect consume_via_helper "claim_from_pool does not consume (content, [secret], portal, message_leaf_index)"
	fixture mint_elsewhere 's/mint_from_bridge\(recipient, amount, label\)/mint_from_bridge(beneficiary, amount, label)/; s/(        token: AztecAddress,\n)/$1        beneficiary: AztecAddress,\n/'
	expect mint_elsewhere "claim_from_pool does not mint with self.call(LabelledToken::at(token).mint_from_bridge(recipient, amount, label))"
	fixture discarded_mint 's/self\.call\((LabelledToken::at\(token\)\.mint_from_bridge\(recipient, amount, label\))\);/let _ = $1;/'
	expect discarded_mint "claim_from_pool does not mint with self.call(LabelledToken::at(token).mint_from_bridge(recipient, amount, label))"
	fixture claim_binder_1 's/(        self\.context\.consume_l1_to_l2_message\(content, \[secret\])/        for amount in [amount] { }\n$1/'
	expect claim_binder_1 "claim_from_pool rebinds amount"
	fixture claim_binder_2 's/(        self\.context\.consume_l1_to_l2_message\(content, \[secret\])/        let f = |recipient| recipient;\n$1/'
	expect claim_binder_2 "claim_from_pool rebinds recipient"
	local before_consume='s/(        self\.context\.consume_l1_to_l2_message\(content, \[secret\])/'
	fixture claim_binder_3 "${before_consume}        let Box { v: amount } = Box { v: 7 };\\n\$1/"
	expect claim_binder_3 "claim_from_pool rebinds amount"
	fixture claim_binder_4 "${before_consume}        let crate::Box { amount } = Box { amount: 7 };\\n\$1/"
	expect claim_binder_4 "claim_from_pool rebinds amount"
	fixture claim_binder_5 's/(        let recipient = self\.msg_sender\(\);\n)/        let self = wrap(self);\n$1/'
	expect claim_binder_5 "claim_from_pool rebinds self"
	fixture claim_param_1 "s/        amount: u128,/        amount : u128,/; ${before_consume}        let amount = 7;\\n\$1/"
	expect claim_param_1 "claim_from_pool rebinds amount"
	fixture claim_param_2 "s/(        token: AztecAddress,\\n)/        pair: (Field, Field),\\n\$1/; ${before_consume}        let amount = 7;\\n\$1/"
	expect claim_param_2 "claim_from_pool rebinds amount"
	fixture claim_param_3 's/        amount: u128,/        mut amount: u128,/'
	expect claim_param_3 "claim_from_pool takes a mutable parameter"
	fixture claim_assign_1 "${before_consume}        amount = 7;\\n\$1/"
	expect claim_assign_1 "claim_from_pool assigns to amount"
	fixture claim_assign_2 's/(        let portal = )/        self.storage = other;\n$1/'
	expect claim_assign_2 "claim_from_pool assigns to self"
	fixture claim_ref_1 's/(        let portal = )/        let s = &mut self.storage;\n$1/'
	expect claim_ref_1 "claim_from_pool takes a mutable reference"
	local mint='self\.call\(LabelledToken::at\(token\)\.mint_from_bridge\(recipient, amount, label\)\);'
	local consume='self\.context\.consume_l1_to_l2_message\(content, \[secret\], portal, message_leaf_index\);'
	local order="claim_from_pool does not bind its five values, consume, then mint, as top-level statements"
	fixture claim_order_1 "s/($mint)/if label == 0 { \$1 }/"
	fixture claim_order_2 "s/($mint)/for i in [0] { \$1 }/"
	fixture claim_order_3 "s/($mint)/let f = || \$1/"
	fixture claim_order_4 "s/($consume)/if label == 0 { \$1 }/"
	fixture claim_order_5 "s/(        let content = [^\\n]*\\n)(        $consume\\n        $mint\\n)/\$2\$1/"
	fixture claim_order_6 "s/($consume)(\\n        )($mint)/\$3\$2\$1/"
	fixture claim_order_7 's/(        )(let secret = derive_claim_secret\(claim_salt, recipient\);)/$1if label != 0 { $2 }/'
	fixture claim_order_8 "s/($consume)/\$1\\n        assert(amount != 0);/"
	fixture claim_order_9 's/(        let recipient = self\.msg_sender\(\);\n)((?:.*\n)*?)(        let secret = [^\n]*\n)/$3$1$2/'
	for form in 1 2 3 4 5 6 7 8 9; do
		expect "claim_order_$form" "$order"
	done

	# Imports of the functions the dataflow names.
	fixture import_pin_1 's/use register_hash_lib::\{get_register_content_hash, REGISTER_SECRET\};/use register_hash_lib::REGISTER_SECRET;\nuse fwd::content_hash as get_register_content_hash;/'
	expect import_pin_1 "src/main.nr does not import get_register_content_hash from register_hash_lib"
	fixture import_pin_2 's/^(contract Hub \{\n)/mod register_hash_lib {\n    pub fn get_register_content_hash(a: EthAddress, b: EthAddress, c: Field, d: Field, e: u8) -> Field { 0 }\n}\n$1/m'
	expect import_pin_2 "the hub names register_hash_lib other than as the head of a use path"
	fixture import_pin_3 's/(\n}\n)$/\n    fn get_register_content_hash(a: EthAddress, b: EthAddress, c: Field, d: Field, e: u8) -> Field { 0 }$1/'
	expect import_pin_3 "the hub names get_register_content_hash other than in a call or a plain import from register_hash_lib"
	fixture import_pin_4 's/^(contract Hub \{\n)/$1    use fwd::*;\n/m'
	expect import_pin_4 "the hub imports by glob"
	fixture import_pin_5 's/(\n}\n)$/\n$1/'
	cp -r "$tmp/import_pin_5/register_hash" "$tmp/import_pin_5/fwd"
	perl -pi -e 's/^register_hash_lib = .*/register_hash_lib = { path = "..\/fwd" }/' "$tmp/import_pin_5/hub/Nargo.toml"
	expect import_pin_5 "the hub does not take register_hash_lib from its sibling directory register_hash"
	fixture import_pin_6 's/(        let commitment = )/        let hash_2 = |x: [Field; 2]| x[0];\n$1/'
	expect import_pin_6 "the hub names hash_2 other than in a call or a plain import from pp_hash"
	fixture import_pin_7 's/^(contract Hub \{\n)/$1    use fwd:: *;\n/m'
	expect import_pin_7 "the hub imports by glob"
	fixture import_pin_8 's/^(contract Hub \{\n)/$1    use fwd::{x, *};\n/m'
	expect import_pin_8 "the hub imports by glob"
	fixture import_pin_9 's/^use claim_secret_lib::derive_claim_secret;\n//m'
	printf 'use claim_secret_lib::derive_claim_secret;\n' >"$tmp/import_pin_9/hub/src/t.nr"
	expect import_pin_9 "src/main.nr does not import derive_claim_secret from claim_secret_lib"
	fixture import_pin_10 's/^(contract Hub \{\n)/use fwd::Fake as LabelledToken;\n$1/m'
	expect import_pin_10 "the hub names LabelledToken other than in a path head or a plain import from labelled_token"
	fixture import_pin_11 's/^(contract Hub \{\n)/use labelled_token::LabelledToken;\n$1/m'
	printf 'labelled_token = { path = "../fwd" }\n' >>"$tmp/import_pin_11/hub/Nargo.toml"
	mkdir -p "$tmp/import_pin_11/fwd/src"
	printf '[package]\nname = "labelled_token"\ntype = "contract"\n' >"$tmp/import_pin_11/fwd/Nargo.toml"
	printf 'contract LabelledToken {}\n' >"$tmp/import_pin_11/fwd/src/main.nr"
	expect import_pin_11 "the hub does not take labelled_token from its sibling directory labelled_token"

	# Attributes and macros around the functions read above.
	fixture claim_attr_1 's/(    #\[external\("private"\)\]\n    fn claim_from_pool)/    #[rewrite]\n$1/'
	expect claim_attr_1 "claim_from_pool is not marked #[external(\"private\")] alone"
	fixture bind_attr_1 's/#\[internal\("private"\)\]\n    fn _bind/#[external("private")]\n    fn _bind/'
	expect bind_attr_1 "_bind is not marked #[internal(\"private\")] alone"
	fixture hub_macro_1 's/(\n}\n)$/\n    comptime fn rewrite(f: FunctionDefinition) {}$1/'
	expect hub_macro_1 "the hub or a path dependency holds quote, a comptime item or an alias named external or internal"

	if [ "$fails" -ne 0 ]; then
		echo "❌ check-sole-consumer self-test FAILED ($fails)" >&2
		exit 1
	fi
	echo "✅ check-sole-consumer self-test passed (the hub and the control upheld; $rejected regressions rejected)"
}

if [ "${1:-}" = "--self-test" ]; then
	self_test
	exit 0
fi
crate="${1:-$here/token_bridge_hub}"
check_crate "$crate" || exit 1
echo "✅ sole-consumer invariant holds: $(basename "$crate") consumes at 2 sites (_bind, claim_from_pool) and no path dependency consumes; claim_from_pool's dataflow is pinned; only publish_validity emits under a caller-chosen tag"
