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
	const waited = cleanup.search(/\n\s*wait 2>\/dev\/null/)
	const removed = cleanup.search(/rm -rf -- "\$TXE_TMP"/)
	expect(waited).toBeGreaterThan(-1)
	expect(removed).toBeGreaterThan(waited)
	expect(script).toMatch(/^trap 'trap "" INT TERM; cleanup' EXIT$/m)
	expect(script).toMatch(/^trap 'exit 130' INT$/m)
	expect(script).toMatch(/^trap 'exit 143' TERM$/m)
})

// A second Ctrl-C while cleanup waits for the server used to run `exit` inside the EXIT trap, leaving the server and
// its TMPDIR behind. The runner's own cleanup and traps run here around a stand-in server that reports the TERM cleanup
// sends it and then takes 2 s to stop; the second signals go out only once it has reported that TERM.
test("a second interrupt during cleanup still stops the server and removes its TMPDIR", async () => {
	const script = readFileSync(RUNNER, "utf8")
	const from = script.indexOf("cleanup() {")
	const to = script.indexOf("trap 'exit 143' TERM\n")
	expect(from).toBeGreaterThan(-1)
	expect(to).toBeGreaterThan(from)
	const dir = mkdtempSync(join(tmpdir(), "txe-runner-test-"))
	const harness = [
		"set -euo pipefail",
		`TXE_TMP="${dir}"`,
		script.slice(from, to + "trap 'exit 143' TERM".length),
		`bash -c 'trap "echo term; sleep 2; exit 0" TERM; echo "ready $$"; while :; do sleep 0.05; done' &`,
		"while :; do sleep 0.05; done",
	].join("\n")
	const runner = Bun.spawn(["bash", "-c", harness], { stdout: "pipe" })
	const lines = linesOf(runner.stdout)
	let server = 0
	const alive = () => {
		if (!(server > 0)) return false
		try {
			process.kill(server, 0)
			return true
		} catch {
			return false
		}
	}
	try {
		server = Number((await lines.until((l) => l.startsWith("ready "))).slice(6))
		expect(Number.isInteger(server) && server > 0).toBe(true)
		runner.kill("SIGINT")
		await lines.until((l) => l === "term")
		runner.kill("SIGINT")
		runner.kill("SIGTERM")
		expect(await runner.exited).toBe(130)
		expect({ alive: alive(), dir: existsSync(dir) }).toEqual({ alive: false, dir: false })
	} finally {
		runner.kill("SIGKILL")
		if (alive()) process.kill(server, "SIGKILL")
		rmSync(dir, { recursive: true, force: true })
	}
}, 15_000)

/** `stream`'s lines as they arrive; `until` resolves with the first unread line `match` takes, failing after 5 s. */
function linesOf(stream: ReadableStream<Uint8Array>) {
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let held = ""
	return {
		async until(match: (line: string) => boolean): Promise<string> {
			const deadline = Date.now() + 5_000
			for (;;) {
				const nl = held.indexOf("\n")
				if (nl >= 0) {
					const line = held.slice(0, nl)
					held = held.slice(nl + 1)
					if (match(line)) return line
					continue
				}
				const { value, done } = await readBy(reader, deadline)
				if (done) throw new Error("the stream ended before a matching line")
				held += decoder.decode(value, { stream: true })
			}
		},
	}
}

/** `reader`'s next chunk by `deadline`. A pending read outlives any deadline checked around it: it is raced, and the reader cancelled on time-out. */
async function readBy(reader: ReadableStreamDefaultReader<Uint8Array>, deadline: number) {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timedOut = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("no matching line within 5 s")), Math.max(0, deadline - Date.now()))
	})
	try {
		return await Promise.race([reader.read(), timedOut])
	} catch (e) {
		await reader.cancel().catch(() => {})
		throw e
	} finally {
		clearTimeout(timer)
	}
}
