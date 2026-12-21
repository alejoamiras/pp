#!/usr/bin/env bash
# Runs a crate's TXE suite (src/test/) against a live TXE oracle server.
#
# Architecture (discovered the hard way):
#   - aztec-nargo's built-in test runner does NOT resolve TXE oracles; they must be served by
#     @aztec-labs/txe over HTTP and passed via --oracle-resolver.
#   - The TXE server resolves DEPENDENCY contract artifacts from the crate's target/, under
#     "<dependency_package_name>-<ContractName>.json". Each crate lists them as `txe.stage` in
#     contracts/crates.json.
#   - A staged artifact MUST be the transpiled one;
#     plain `nargo compile` output is rejected ("public bytecode has not been transpiled").
#   - Long TXE calls die on nargo's default foreign-call timeout; upstream CI raises it.
#   - The server's dependency set is the committed mini-project in ../txe-server (frozen lockfile),
#     never an ad-hoc `bun add` — its transitives are part of the supply chain.
#   - `env.deploy` loads the crate's OWN contract from target/ too, not from the source `nargo test`
#     compiles, so the crate is rebuilt first: a stale artifact would test old code.
#
# Usage: scripts/run-txe-tests.sh [--crate <name>] [nargo flags...] [-- test names...]
#   <name> is a contracts/crates.json crate with a `txe` gate; token_bridge_hub by default.
#
# Pass criteria are per crate: a committed `txe-manifest.txt` names every test that must pass and
# holds at least the manifest's `txe.floor` names, so a dropped `mod test;` or a silently skipped
# file cannot read as green.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"          # contracts/bridge/aztec
repo_root="$(cd "$here/../../.." && pwd)"
crates() { (cd "$repo_root" && bun scripts/ci-cd/crates.ts "$@"); }
AZTEC_HOME="$(bun "$repo_root/packages/run-isolation/src/aztec-toolchain-cli.ts" bin/aztec-nargo)"
NARGO="$AZTEC_HOME/bin/aztec-nargo"

crate="token_bridge_hub"
if [ "${1:-}" = "--crate" ]; then
  crate="${2:-}"; shift 2
fi
floor="$(crates get "$crate" txe.floor)" || {
  echo "usage: $0 [--crate <a contracts/crates.json crate with a txe gate>] [nargo flags...] [-- test names...]" >&2; exit 2; }
# Everything before `--` is a nargo flag (with or without a value); only names after `--` filter.
nargo_flags=()
filters=()
seen_sep=0
for a in "$@"; do
  if [ "$seen_sep" = 1 ]; then filters+=("$a")
  elif [ "$a" = "--" ]; then seen_sep=1
  else nargo_flags+=("$a")
  fi
done
tb="$repo_root/$(crates get "$crate" path)"
mkdir -p "$tb/target"

# Port is per-run, not fixed: many agents share this host, and a hardcoded 8080 either collides
# with another run or — worse — silently reuses ITS server and reports results from a foreign
# oracle.
#
# Asking the kernel for a free port and releasing it leaves a window in which another process
# can take it, so retry the whole claim-and-bind rather than trusting one probe. The retry is
# what makes this safe, not the probe itself.
pick_free_port() {
  node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})'
}
PORT_PINNED=1
if [ -z "${TXE_PORT:-}" ]; then
  PORT_PINNED=0
  TXE_PORT="$(pick_free_port)"
fi
TXE_PKG_DIR="$here/txe-server"
TXE_PID=""
TXE_TMP=""

# The server keeps its stores (shared contracts, each session's world state and contracts), the
# simulator's sockets and the native logs under its TMPDIR, and deletes a store only when a session
# closes it; its SIGTERM and SIGINT handlers exit without closing any. So each server this script
# starts gets its own TMPDIR, and cleanup removes it once that server has exited.
#
# Tear down ONLY the server this script started, and only its TMPDIR. A run that reused a
# caller-supplied port leaves that server alone; `pkill -f txe` would kill another agent's oracle
# mid-suite. Every command tolerates failure: this also runs from the EXIT trap under `set -e`.
# The server is this shell's only background job, so cleanup asks bash which of its jobs still run
# rather than trusting TXE_PID: that also covers a signal between the launch and `$!`, and a PID bash
# has already reaped, which may belong to another process by now.
cleanup() {
  local -a running
  mapfile -t running < <(jobs -pr)
  if [ "${#running[@]}" -gt 0 ]; then
    kill "${running[@]}" 2>/dev/null || true
    for _ in $(seq 1 50); do [ -n "$(jobs -pr)" ] || break; sleep 0.1 || true; done
    mapfile -t running < <(jobs -pr)
    [ "${#running[@]}" -eq 0 ] || kill -KILL "${running[@]}" 2>/dev/null || true
  fi
  wait 2>/dev/null || true
  if [ -n "$TXE_TMP" ]; then
    rm -rf -- "$TXE_TMP" || true
    TXE_TMP=""
  fi
  return 0
}
# An interrupt ends the script, and the EXIT trap cleans up once; a trap that only cleaned up would
# let the script carry on and start another server. A second signal during that cleanup would run
# `exit` inside the EXIT trap and skip the rest, so the exit path ignores them.
trap 'trap "" INT TERM; cleanup' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ── 1. Rebuild the crate, then stage dependency artifacts into <crate>/target/ ──────
# The build is reproducible: an unchanged source leaves the committed artifact byte-identical.
# A staged artifact of another crate is rebuilt first, for the same reason.
build_list="$(crates get "$crate" txe.build)"
mapfile -t builds <<< "$build_list"
AZTEC_HOME="$AZTEC_HOME" bash "$here/scripts/compile.sh" "${builds[@]}"
# A package's artifact resolves through a workspace's declared dependency, never a root
# node_modules: this repo uses bun's isolated linker, so there is no hoisted one to look in.
while IFS= read -r staged; do
  [ -n "$staged" ] || continue
  [ -f "$repo_root/$staged" ] || { echo "staged artifact missing at $staged — run bun install." >&2; exit 1; }
  cp "$repo_root/$staged" "$tb/target/"
done < <(crates get "$crate" txe.stage)

# TXE speaks JSON-RPC and does not answer a bare GET, so `curl -sf` reports failure even once
# it is serving. Probe the TCP socket instead — the original HTTP probe never succeeded, which
# only went unnoticed because the wait loop fell through and ran the suite anyway.
txe_up() { (exec 3<>"/dev/tcp/127.0.0.1/$TXE_PORT") 2>/dev/null; }

# ── 2. Start our own TXE server ─────────────────────────────────────────────────────
if [ "$PORT_PINNED" = "1" ] && txe_up; then
  echo "reusing the TXE server already listening on :$TXE_PORT (caller-pinned)"
else
  if [ ! -f "$TXE_PKG_DIR/node_modules/@aztec-labs/txe/dest/bin/index.js" ]; then
    (cd "$TXE_PKG_DIR" && bun install --frozen-lockfile >/dev/null 2>&1) || {
      echo "txe-server install failed — run: (cd $TXE_PKG_DIR && bun install --frozen-lockfile)" >&2; exit 1; }
  fi
  # Retry the whole claim-and-bind: another process can take the port between our probe
  # releasing it and the server binding it. Only an unpinned port may be re-picked — a caller
  # who named a port gets one attempt and a clear failure.
  started=0
  # Under the cache dir, not the checkout: the simulator binds `cdb-ts-<pid>-<thread>-<n>.sock` (29 bytes
  # at most here) in TMPDIR, and Linux caps a socket path at 107. XDG ignores a relative XDG_CACHE_HOME.
  case "${XDG_CACHE_HOME:-}" in /*) txe_cache="$XDG_CACHE_HOME" ;; *) txe_cache="$HOME/.cache" ;; esac
  txe_tmp_root="$txe_cache/pp/txe"
  if [ "$(printf %s "$txe_tmp_root/run.XXXXXX/" | wc -c)" -gt $((107 - 29)) ]; then
    echo "run-txe-tests.sh: $txe_tmp_root is too long for the simulator's socket path (107 bytes); set XDG_CACHE_HOME to a shorter absolute path" >&2
    exit 1
  fi
  mkdir -p "$txe_tmp_root"
  for attempt in 1 2 3; do
    echo "starting TXE server on :$TXE_PORT (attempt $attempt) ..."
    TXE_TMP="$(mktemp -d "$txe_tmp_root/run.XXXXXX")"
    echo "TXE server temp dir: $TXE_TMP (removed when this script exits)"
    # NOTE: run under NODE, not bun — native lmdb bindings crash under bun. `exec` so $! is the
    # server itself rather than a subshell that exits and orphans it.
    (cd "$TXE_PKG_DIR" && TMPDIR="$TXE_TMP" TXE_PORT="$TXE_PORT" NODE_OPTIONS="--max-old-space-size=8192" \
      exec node node_modules/@aztec-labs/txe/dest/bin/index.js > "$TXE_PKG_DIR/txe-$TXE_PORT.log" 2>&1) &
    TXE_PID=$!
    for _ in $(seq 1 60); do
      txe_up && break
      kill -0 "$TXE_PID" 2>/dev/null || break   # died early — stop waiting, read the log
      sleep 1
    done
    if txe_up && kill -0 "$TXE_PID" 2>/dev/null; then
      started=1
      break
    fi
    cleanup
    TXE_PID=""
    [ "$PORT_PINNED" = "1" ] && break
    TXE_PORT="$(pick_free_port)"
  done
  [ "$started" = "1" ] || {
    echo "TXE server never came up on :$TXE_PORT — see $TXE_PKG_DIR/txe-$TXE_PORT.log" >&2
    exit 1
  }
fi

# ── 3. Run the suite ────────────────────────────────────────────────────────────────
export NARGO_FOREIGN_CALL_TIMEOUT=1200000
cd "$tb"
# One TXE server, concurrency bounded by its store: the server's lmdb store opens with
# maxReaders 2, and nargo defaults to one test thread per core. Any thread count above the
# reader limit is a gamble — past a few dozen tests the limit is exceeded and the native binding
# aborts the whole process with an uncaught Napi::Error (four threads passed one CI run and
# aborted the next, after 35 tests). Every test still in flight then fails with "Failed calling
# external resolver", which reads like a suite-wide breakage rather than a capacity limit — and
# any bare `should_fail` test passes vacuously on that connect error. Two threads finish the hub's
# suite in a few minutes; override with TXE_TEST_THREADS only if the server gains readers.
TEST_THREADS="${TXE_TEST_THREADS:-2}"
# Not exec: that would replace this shell and skip the EXIT trap, orphaning the TXE server.
# tee, and assert a POSITIVE count afterwards: nargo exits 0 when it discovers no tests at all,
# so dropping `mod test;` would otherwise read as a clean pass.
set -o pipefail
"$NARGO" test --force --show-output --test-threads "$TEST_THREADS" --oracle-resolver "http://127.0.0.1:$TXE_PORT" "${nargo_flags[@]}" "${filters[@]}" \
  | tee "$tb/txe-run.log"
rc=$?
grep -qE "[1-9][0-9]* tests? passed" "$tb/txe-run.log" || {
  echo "run-txe-tests.sh: nargo reported no passing tests — is the test module still wired in?" >&2
  exit 1
}
# Named manifest: every required test must appear as passed in the log. A test-NAME filter (a
# subset run) skips this check, since a partial run is never a pass claim; flags do not. The
# manifest itself is required and must carry at least the crate's floor of names — an emptied
# manifest is not a pass criterion either.
if [ "${#filters[@]}" -eq 0 ]; then
  [ -f "$tb/txe-manifest.txt" ] || { echo "run-txe-tests.sh: $tb/txe-manifest.txt is missing" >&2; exit 1; }
  named=$(grep -E '^[A-Za-z_][A-Za-z0-9_]*$' "$tb/txe-manifest.txt" | sort -u | wc -l | tr -d ' ')
  if [ "$named" -lt "$floor" ]; then
    echo "run-txe-tests.sh: $tb/txe-manifest.txt names $named tests; the floor for $crate is $floor" >&2
    exit 1
  fi
  missing=0
  # Stripped once, not piped per name: under pipefail, `sed | grep -q` fails whenever grep's early
  # exit SIGPIPEs sed, which happens for a match near the top of a log larger than the pipe buffer.
  run_log="$(sed -E 's/\x1b\[[0-9;]*m//g' "$tb/txe-run.log")"
  # `|| [ -n "$name" ]` also checks a last line without a newline, which the floor count includes.
  while IFS= read -r name || [ -n "$name" ]; do
    [ -z "$name" ] && continue
    case "$name" in \#*) continue ;; esac
    # Anchored on the module separator so a manifest entry cannot be satisfied by a longer name
    # ending in it.
    if ! grep -qE "Testing [A-Za-z0-9_:]*::${name} \.\.\. ok" <<<"$run_log"; then
      echo "run-txe-tests.sh: required test '$name' did not pass" >&2
      missing=1
    fi
  done < "$tb/txe-manifest.txt"
  [ "$missing" = "0" ] || exit 1
fi
exit "$rc"
