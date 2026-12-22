#!/usr/bin/env bash
# The comment and string scanner the static Noir checks share (check-sole-consumer.sh,
# check-no-class-update.sh): sourced for `clean`, run with `--self-test` to replay its cases.
#
# Usage: . noir-clean.sh  |  noir-clean.sh --self-test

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

# Each case: Noir text and the exact text `clean` must make of it.
clean_self_test() {
	local fails=0 got
	clean_case() {
		got=$(printf '%b' "$2" | clean)
		if [ "$got" = "$3" ]; then
			echo "✔ clean $1"
		else
			echo "✖ clean $1: got [$got], want [$3]" >&2
			fails=1
		fi
	}
	clean_case nested_block 'a /* b /* c */ d */ e' 'a e'
	clean_case line_comment_inside_nested '/* /* */ // */ live();' ' live();'
	clean_case line_comment 'a // b /* c\nd' 'a d'
	clean_case unclosed_block 'a /* b /* c */' 'a '
	clean_case string_with_slashes '"a//b" live();' '"x612f2f62" live();'
	clean_case string_with_block_end '"*/" live();' '"x2a2f" live();'
	clean_case escaped_quote '"a\\"//" live();' '"x615c222f2f" live();'
	clean_case raw_string 'r"a//b" live();' '"x612f2f62" live();'
	clean_case raw_string_hashes 'r#"a"//"# live();' '"x61222f2f" live();'
	clean_case r_ending_a_word 'bar"x" live();' 'bar"x78" live();'
	clean_case whitespace_flattened 'a\n\t  b' 'a b'
	[ "$fails" = 0 ] && echo "✅ noir-clean self-test" || return 1
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	set -euo pipefail
	case "${1:-}" in
		--self-test) clean_self_test ;;
		*) echo "usage: noir-clean.sh --self-test (or source it for clean)" >&2; exit 2 ;;
	esac
fi
