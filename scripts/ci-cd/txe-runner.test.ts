import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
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
	expect(script).toMatch(/^\s*txe_tmp_root="\$txe_cache\/pp\/txe"$/m)
	expect(script).toMatch(/^\s*\(cd "\$TXE_PKG_DIR" && TMPDIR="\$TXE_TMP" TXE_PORT=/m)
	const cleanup = script.slice(script.indexOf("cleanup() {"), script.indexOf("\n}\n", script.indexOf("cleanup() {")))
	const waited = cleanup.search(/wait "\$TXE_PID"/)
	const removed = cleanup.search(/rm -rf -- "\$TXE_TMP"/)
	expect(waited).toBeGreaterThan(-1)
	expect(removed).toBeGreaterThan(waited)
	expect(script).toMatch(/^trap 'trap "" INT TERM; cleanup' EXIT$/m)
	expect(script).toMatch(/^trap 'exit 130' INT$/m)
	expect(script).toMatch(/^trap 'exit 143' TERM$/m)
})

// A second Ctrl-C while cleanup waits for the server used to run `exit` inside the EXIT trap, leaving the server and
// its TMPDIR behind. The runner's own cleanup and traps run here around a stand-in server that takes 1 s to stop.
test("a second interrupt during cleanup still stops the server and removes its TMPDIR", async () => {
	const script = readFileSync(RUNNER, "utf8")
	const block = script.slice(script.indexOf("txe_running() {"), script.indexOf("trap 'exit 143' TERM\n") + 21)
	const dir = mkdtempSync(join(tmpdir(), "txe-runner-test-"))
	const harness = [
		"set -euo pipefail",
		'TXE_PID=""',
		`TXE_TMP="${dir}"`,
		block,
		`bash -c 'trap "sleep 1; exit 0" TERM; while :; do sleep 0.05; done' &`,
		"TXE_PID=$!",
		'echo "$TXE_PID"',
		"while :; do sleep 0.05; done",
	].join("\n")
	const runner = Bun.spawn(["bash", "-c", harness], { stdout: "pipe" })
	const reader = runner.stdout.getReader()
	const server = Number(new TextDecoder().decode((await reader.read()).value).trim())
	const alive = () => {
		try {
			process.kill(server, 0)
			return true
		} catch {
			return false
		}
	}
	try {
		runner.kill("SIGINT")
		await Bun.sleep(300)
		runner.kill("SIGINT")
		runner.kill("SIGTERM")
		expect(await runner.exited).toBe(130)
		expect({ alive: alive(), dir: existsSync(dir) }).toEqual({ alive: false, dir: false })
	} finally {
		if (alive()) process.kill(server, "SIGKILL")
		rmSync(dir, { recursive: true, force: true })
	}
})
