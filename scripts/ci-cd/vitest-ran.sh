#!/usr/bin/env bash
# vitest-ran.sh REPORT ROOT FILE...: fails unless vitest's JSON report REPORT passed with no failed, skipped or to-do
# test, its files are exactly ROOT/FILE... (ROOT an absolute package directory, FILE relative to it), and every file
# passed with at least one test, all passed. Vitest exits 0 on a skipped test, a skipped file and a glob that matches
# nothing, so a gate that reads only its exit code can pass while running none of its suite.
set -euo pipefail
if [ "$#" -lt 3 ] || [ "${2#/}" = "$2" ]; then
	echo "usage: vitest-ran.sh REPORT ROOT FILE... (ROOT absolute)" >&2
	exit 2
fi
report=$1
root=${2%/}
shift 2
if ! jq -e --arg root "$root" --args '.success and .numFailedTests == 0 and .numPendingTests == 0 and .numTodoTests == 0
	and ([.testResults[].name] | sort) == ([$ARGS.positional[] | $root + "/" + .] | sort)
	and all(.testResults[]; .status == "passed"
		and (.assertionResults | length) > 0 and all(.assertionResults[]; .status == "passed"))' \
	"$@" <"$report" >/dev/null; then
	echo "::error::$report: expected exactly $* under $root to pass, each with a test and nothing skipped or left to do; got:"
	jq -c '{success, numFailedTests, numPendingTests, numTodoTests,
		files: [.testResults[] | {file: .name, status, tests: (.assertionResults | length)}]}' <"$report"
	exit 1
fi
