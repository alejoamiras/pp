import { spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync, statSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { killGroup, type OwnedChild, own, ownsGroup } from "@pp/run-isolation/process"
import { groupAlive, groupGone, groupMembers, signalGroup } from "@pp/run-isolation/process-group"
import { describe, expect, it, onTestFinished } from "vitest"

// The bot's PXE hashes through bb.js's native sync server, a `bb` process Aztec starts in the caller's
// group at import. A SIGTERM that reaches `bb` while the caller still hashes leaves the caller blocked on
// the dead ring for good, so the caller must get its stop first and `bb` only once it has gone.

const CHILD = fileURLToPath(new URL("./bb-sync-stop.child.ts", import.meta.url))
const SETUP_TRIES = 3
const READY_MS = 20_000

type Ring = { path: string; inode: number }

/** The shared-memory rings `pid` has mapped, each with the inode it maps, so only that file is ever removed. */
function ringsOf(pid: number): Ring[] {
	try {
		const rings = new Map<string, number>()
		for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
			const [, , , , inode, path] = line.trim().split(/\s+/)
			if (path?.startsWith(`/dev/shm/bb-sync-${pid}-`)) rings.set(path, Number(inode))
		}
		return [...rings].map(([path, inode]) => ({ path, inode }))
	} catch {
		return []
	}
}

/** Whether `r.path` still names the file the child mapped; another process may have made a new one since. */
function stillOurs(r: Ring): boolean {
	try {
		return statSync(r.path).ino === r.inode
	} catch {
		return false
	}
}

/** A child whose hashes go through the native server; bb.js falls back to Wasm when it cannot start one. */
async function nativeChild(): Promise<{ owned: OwnedChild; out: () => string; rings: Ring[]; up: string }> {
	const misses: string[] = []
	for (let attempt = 1; attempt <= SETUP_TRIES; attempt++) {
		const started = performance.now()
		const child = spawn(process.execPath, [CHILD], { detached: true, stdio: ["ignore", "pipe", "inherit"] })
		const owned = own(child)
		const pgid = child.pid as number
		const rings: Ring[] = []
		onTestFinished(async () => {
			if (ownsGroup(owned)) signalGroup(pgid, "SIGKILL")
			await groupGone(pgid, 5_000)
			for (const r of rings) if (stillOurs(r)) rmSync(r.path, { force: true })
		})
		let out = ""
		child.stdout?.on("data", (b: Buffer) => (out += b))
		await Promise.race([new Promise((r) => child.stdout?.once("data", r)), owned.exited, sleep(READY_MS)])
		const ms = Math.round(performance.now() - started)
		rings.push(...ringsOf(pgid))
		const bb = groupMembers(pgid).some((m) => /(^|\/)bb$/.test(m.args.split(" ")[0] ?? ""))
		if (out.startsWith("ready") && bb && rings.length > 0)
			return { owned, out: () => out, rings, up: `bb.js native sync server up in ${ms} ms (attempt ${attempt})` }
		misses.push(`attempt ${attempt}: ${ms} ms, ${owned.exitReason() ?? "running"}, bb member ${bb}, rings ${rings.length}`)
		await killGroup(owned, 1_000)
	}
	throw new Error(`setup failure, not a result: no native bb.js sync server in ${SETUP_TRIES} tries (${misses.join("; ")})`)
}

describe.skipIf(!existsSync("/proc/self/maps"))("a stop reaches bb.js's sync server only after its caller", () => {
	it("the caller finishes its teardown hash and exits 0, then the group and its rings are gone", async ({ annotate }) => {
		const { owned, out, rings, up } = await nativeChild()
		await annotate(up)
		const pgid = owned.child.pid as number
		expect(await killGroup(owned, 10_000)).toBe(true)
		expect(owned.exitReason()).toBe("exit code 0")
		expect(out()).toContain("stopped")
		expect(groupAlive(pgid)).toBe(false)
		expect(rings.filter(stillOurs).map((r) => r.path)).toEqual([])
	}, 120_000)
})
