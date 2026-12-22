#!/usr/bin/env bash
# vitest-ran.sh REPORT FILE...: fails unless vitest's JSON report REPORT passed with no failed, skipped or to-do test,
# its files are exactly FILE... (paths relative to the package, each matching the end of one reported path), and every
# file passed with at least one test, all passed. Vitest exits 0 on a skipped test, a skipped file and a glob that
# matches nothing, so a gate that reads only its exit code can pass while running none of its suite.
set -euo pipefail
report=$1
shift
if ! jq -e --args '. as $r
	| def named($f): [$ARGS.positional[] | select(. as $p | $f.name | endswith("/" + $p))] | length;
	$r.success and $r.numFailedTests == 0 and $r.numPendingTests == 0 and $r.numTodoTests == 0
	and ($r.testResults | length) == ($ARGS.positional | length)
	and all($r.testResults[]; .status == "passed" and named(.) == 1
		and (.assertionResults | length) > 0 and all(.assertionResults[]; .status == "passed"))
	and all($ARGS.positional[]; . as $p | any($r.testResults[]; .name | endswith("/" + $p)))' \
	"$@" <"$report" >/dev/null; then
	echo "::error::$report: expected exactly $* to pass, each with a test and nothing skipped or left to do; got:"
	jq -c '{success, numFailedTests, numPendingTests, numTodoTests,
		files: [.testResults[] | {file: .name, status, tests: (.assertionResults | length)}]}' <"$report"
	exit 1
fi
