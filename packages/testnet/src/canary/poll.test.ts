import { describe, expect, it, vi } from "vitest"
import { SnapshotError } from "@pp/label-paths"
import { CanaryError } from "../report"
import { MAX_FAULTS, type Reread, rereadUntil } from "./poll"

const timeout = Object.assign(new Error("request timed out at https://rpc.example/KEY"), { name: "TimeoutError" })

/** A read answering `outs` in order: an Error rejects, a value resolves. */
const reads = (...outs: unknown[]) => {
	const f = vi.fn()
	for (const o of outs) o instanceof Error ? f.mockRejectedValueOnce(o) : f.mockResolvedValueOnce(o)
	return f
}

/** A wait of at most `max` reads, 0 ms apart, for a read of 1; `lines` holds what it logged. */
function wait(read: () => Promise<unknown>, max: number) {
	const lines: string[] = []
	const o: Reread<unknown> = {
		read,
		done: (v) => v === 1,
		over: (n) => n >= max,
		pauseMs: 0,
		errorClass: "NOTES_NOT_SYNCED",
		what: "the note never showed",
		log: (l) => lines.push(l),
	}
	return { run: () => rereadUntil(o), lines }
}

describe("rereadUntil", () => {
	it("reads again past failed reads, and ends as READ_FAULT only after more than MAX_FAULTS in a row", async () => {
		const F = timeout
		// An answered read restarts the count: five faults, a pending answer, five more, then the value.
		const flaky = reads(F, F, F, F, F, 0, F, F, F, F, F, 1)
		const synced = wait(flaky, 30)
		await expect(synced.run()).resolves.toBe(1)
		const dead = reads(...Array.from({ length: MAX_FAULTS + 1 }, () => F))
		const failed = wait(dead, 30)
		await expect(failed.run()).rejects.toThrow(
			/^READ_FAULT: 6 failed reads in a row in the NOTES_NOT_SYNCED wait, the last TimeoutError$/,
		)
		expect([flaky.mock.calls.length, dead.mock.calls.length, synced.lines[0]]).toEqual([
			12,
			MAX_FAULTS + 1,
			"READ_FAULT TimeoutError absorbed (1 of 5) by the NOTES_NOT_SYNCED wait",
		])
		// A fault is named by its class alone: the library's message can carry the endpoint it called.
		expect([...synced.lines, ...failed.lines].filter((l) => l.includes("rpc.example"))).toEqual([])
	})

	it("ends at once on a read's verdict, and counts failed reads toward a wait's reads", async () => {
		for (const verdict of [new SnapshotError("RootMismatch", "poolRoot"), new CanaryError("FAILED", "BOT_RECORD", "x")]) {
			const refused = reads(verdict, 1)
			await expect(wait(refused, 30).run()).rejects.toBe(verdict)
			expect(refused.mock.calls.length).toBe(1)
		}
		const stale = reads(timeout, 0, 0, 1)
		await expect(wait(stale, 3).run()).rejects.toThrow(/^NOTES_NOT_SYNCED: the note never showed$/)
		expect(stale.mock.calls.length).toBe(3)
	})
})
