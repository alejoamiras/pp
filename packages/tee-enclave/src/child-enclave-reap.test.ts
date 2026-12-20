import { existsSync, statSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

import { afterAll, describe, expect, it } from "vitest"

import { type Ring, REAP_TIMEOUT_MS, reapChildEnclaves, ringsOf, startChildEnclave } from "./testing/child-enclave"

const RINGS_MS = 20_000

afterAll(reapChildEnclaves, REAP_TIMEOUT_MS)

const groupGone = (pgid: number) => {
	try {
		process.kill(-pgid, 0)
		return false
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ESRCH"
	}
}

const present = (ring: Ring) => {
	try {
		return statSync(ring.path).ino === ring.inode
	} catch {
		return false
	}
}

/** The rings `pid` maps once bb.js has started a native server for it, or none past the deadline. */
async function ringsOnceMapped(pid: number): Promise<Ring[]> {
	const deadline = performance.now() + RINGS_MS
	while (performance.now() < deadline) {
		const rings = ringsOf(pid)
		if (rings.length > 0) return rings
		await sleep(100)
	}
	return []
}

describe.skipIf(!existsSync("/proc/self/maps"))("reaping a child enclave", () => {
	it("stops its group so every native bb removes its own rings", async () => {
		const { child } = await startChildEnclave()
		const pid = child.pid as number
		const rings = await ringsOnceMapped(pid)
		expect(rings.length, "bb.js started no native server for the enclave, so nothing here can leak").toBeGreaterThan(0)

		const leftBehind = await reapChildEnclaves()

		expect(leftBehind, "rings the stopped enclave left for the reaper to remove").toEqual([])
		expect(rings.filter(present)).toEqual([])
		expect(groupGone(pid)).toBe(true)
	}, 60_000)

	it("removes, by inode, the rings of an enclave whose group was killed long before the reap", async () => {
		const { child } = await startChildEnclave()
		const pid = child.pid as number
		const rings = await ringsOnceMapped(pid)
		expect(rings.length, "bb.js started no native server for the enclave, so nothing here can leak").toBeGreaterThan(0)
		process.kill(-pid, "SIGKILL")
		await sleep(3_000)

		const removed = await reapChildEnclaves()

		const byPath = (a: Ring, b: Ring) => a.path.localeCompare(b.path)
		expect(removed.toSorted(byPath)).toEqual(rings.toSorted(byPath))
		expect(rings.filter(present)).toEqual([])
	}, 60_000)

	it("stops an enclave spawned while a reap runs in the next call's reap", async () => {
		const first = await startChildEnclave({ PP_TEE_MOCK_TERM_DELAY_MS: "4000" })
		const firstReap = reapChildEnclaves()
		// The reap starts, and takes its snapshot, before any timer fires.
		await sleep(0)
		const late = await startChildEnclave()
		const pid = late.child.pid as number
		const rings = await ringsOnceMapped(pid)
		expect(rings.length, "bb.js started no native server for the enclave, so nothing here can leak").toBeGreaterThan(0)
		expect(first.child.exitCode ?? first.child.signalCode, "the first reap ended before the second was called").toBeNull()

		const reaped = await Promise.all([firstReap, reapChildEnclaves()])

		expect(reaped).toEqual([[], []])
		expect(groupGone(first.child.pid as number)).toBe(true)
		expect(groupGone(pid)).toBe(true)
		expect(rings.filter(present)).toEqual([])
	}, 60_000)
})
