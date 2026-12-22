#!/usr/bin/env bash
# vitest-ran.sh REPORT FILE...: fails unless vitest's JSON report REPORT passed with no failed, skipped or to-do test
# and its passed test files are exactly FILE... by base name. Vitest exits 0 on a skipped test, a skipped file and a
# glob that matches nothing, so a gate that reads only its exit code can pass while running none of its suite.
set -euo pipefail
report=$1
shift
if ! jq -e --args '.success and .numFailedTests == 0 and .numPendingTests == 0 and .numTodoTests == 0
	and ([.testResults[] | select(.status == "passed") | .name | split("/") | last] | sort) == ($ARGS.positional | sort)' \
	"$@" <"$report" >/dev/null; then
	echo "::error::$report: expected exactly $* to pass with nothing skipped or left to do; got:"
	jq -c '{success, numFailedTests, numPendingTests, numTodoTests, files: [.testResults[] | {file: (.name | split("/") | last), status}]}' <"$report"
	exit 1
fi
