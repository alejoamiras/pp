import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const RUNNER = join(import.meta.dir, "..", "..", "contracts/bridge/aztec/scripts/run-txe-tests.sh")

// `env.deploy` loads the crate's own contract from target/, so without a rebuild a source change is
// tested against its stale artifact and a `should_fail_with` on a changed message still passes.
// `txe.build` ends with the crate itself (crates.test.ts).
test("the TXE runner rebuilds the crate under test before it runs the suite", () => {
	const script = readFileSync(RUNNER, "utf8")
	expect(script).toMatch(/^build_list="\$\(crates get "\$crate" txe\.build\)"$/m)
	const build = script.search(/^[^#\n]*scripts\/compile\.sh" "\$\{builds\[@\]\}"/m)
	const suite = script.search(/^[^#\n]*"\$NARGO" test /m)
	expect(build).toBeGreaterThan(-1)
	expect(suite).toBeGreaterThan(build)
})

// The server deletes a store only when a session closes it, and exits on TERM or INT without closing any: run with
// the default temp dir, every run left its stores in /tmp. Each server gets its own TMPDIR, removed once it has exited.
test("the TXE runner gives its server its own TMPDIR and removes it after the server exits", () => {
	const script = readFileSync(RUNNER, "utf8")
	expect(script).toMatch(/^\s*TXE_TMP="\$\(mktemp -d "\$txe_tmp_root\/run\.XXXXXX"\)"$/m)
	expect(script).toMatch(/^\s*txe_tmp_root="\$\{XDG_CACHE_HOME:-\$HOME\/\.cache\}\/pp\/txe"$/m)
	expect(script).toMatch(/^\s*\(cd "\$TXE_PKG_DIR" && TMPDIR="\$TXE_TMP" TXE_PORT=/m)
	const cleanup = script.slice(script.indexOf("cleanup() {"), script.indexOf("\n}\n", script.indexOf("cleanup() {")))
	const waited = cleanup.search(/wait "\$TXE_PID"/)
	const removed = cleanup.search(/rm -rf -- "\$TXE_TMP"/)
	expect(waited).toBeGreaterThan(-1)
	expect(removed).toBeGreaterThan(waited)
	expect(script).toMatch(/^trap cleanup EXIT$/m)
	expect(script).toMatch(/^trap 'exit 130' INT$/m)
})
