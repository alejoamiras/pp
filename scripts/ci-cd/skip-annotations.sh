#!/usr/bin/env bash
# Refuses a commit message on stdin that tells GitHub to skip workflows: a bracketed annotation
# anywhere, or a `skip-checks: true` line. On a pull request GitHub reads them only in the head commit;
# on a push, in the commit it lands. A PR title becomes the squash subject, and a squash body that lists
# every commit's message carries the earlier ones, so either can pass the PR's checks and then land on
# main with no push-triggered run. The match is deliberately broader than GitHub's: any case, any line.
set -euo pipefail

pattern='\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:[[:space:]]*true[[:space:]]*$'
# grep exits 1 on no match; any other failure must not read as a clean message.
found="$(grep -ioE "$pattern")" || { [ $? -eq 1 ] && exit 0; exit 2; }
echo "skip annotation '${found%%$'\n'*}': GitHub would run no workflow on the push that lands it; reword it" >&2
exit 1
