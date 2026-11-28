import { spawn } from "node:child_process"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { killGroup, type OwnedChild, own, ownsGroup } from "@pp/run-isolation/process"
import { groupAlive, groupGone, groupMembers, signalGroup } from "@pp/run-isolation/process-group"
import { describe, expect, it, onTestFinished } from "vitest"

// The bot's PXE hashes through bb.js's native sync server, a `bb` process Aztec starts in the caller's
// group at import. A SIGTERM that reaches `bb` while the caller still hashes leaves the caller blocked on
// the dead ring for good, so the caller must get its stop first and `bb` only once it has gone.

const CHILD = fileURLToPath(new URL("./bb-sync-stop.child.ts", import.meta.url))
const SHM = "/dev/shm"
const SETUP_TRIES = 3
const segments = (pid: number) => readdirSync(SHM).filter((n) => n.startsWith(`bb-sync-${pid}-`))

/** A child whose hashes go through the native server; bb.js falls back to Wasm when it cannot start one. */
async function nativeChild(): Promise<{ owned: OwnedChild; out: () => string; up: string }> {
	const misses: string[] = []
	for (let attempt = 1; attempt <= SETUP_TRIES; attempt++) {
		const started = performance.now()
		const child = spawn(process.execPath, [CHILD], { detached: true, stdio: ["ignore", "pipe", "inherit"] })
		const owned = own(child)
		const pgid = child.pid as number
		onTestFinished(async () => {
			if (ownsGroup(owned)) signalGroup(pgid, "SIGKILL")
			await groupGone(pgid, 5_000)
			for (const n of segments(pgid)) rmSync(join(SHM, n), { force: true })
		})
		let out = ""
		child.stdout?.on("data", (b: Buffer) => (out += b))
		await Promise.race([new Promise((r) => child.stdout?.once("data", r)), owned.exited])
		const ms = Math.round(performance.now() - started)
		const bb = groupMembers(pgid).some((m) => /(^|\/)bb$/.test(m.args.split(" ")[0] ?? ""))
		if (out.startsWith("ready") && bb && segments(pgid).length > 0) {
			return { owned, out: () => out, up: `bb.js native sync server up in ${ms} ms (attempt ${attempt})` }
		}
		misses.push(`attempt ${attempt}: ${ms} ms, ${owned.exitReason() ?? "running"}, bb member ${bb}, segments ${segments(pgid).length}`)
		await killGroup(owned, 1_000)
	}
	throw new Error(`setup failure, not a result: no native bb.js sync server in ${SETUP_TRIES} tries (${misses.join("; ")})`)
}

describe.skipIf(!existsSync(SHM))("a stop reaches bb.js's sync server only after its caller", () => {
	it("the caller finishes its teardown hash and exits 0, then the group and its segments are gone", async ({ annotate }) => {
		const { owned, out, up } = await nativeChild()
		await annotate(up)
		const pgid = owned.child.pid as number
		expect(await killGroup(owned, 10_000)).toBe(true)
		expect(owned.exitReason()).toBe("exit code 0")
		expect(out()).toContain("stopped")
		expect(groupAlive(pgid)).toBe(false)
		expect(segments(pgid)).toEqual([])
	}, 90_000)
})
