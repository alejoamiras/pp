import { describe, expect, it } from "vitest"
import { countedByLabel, type SweepIo, sweepLabels } from "./sweep"

/** A holder's notes by label; `stale` reads come back first, as a wallet whose two reads disagree. */
function holder(notes: Record<string, bigint[]>, stale: Record<string, bigint[][]> = {}) {
	const burns: [bigint, bigint][] = []
	const io: SweepIo = {
		values: async (label) => stale[String(label)]?.shift() ?? [...(notes[String(label)] ?? [])],
		burn: async (label, amount) => {
			burns.push([label, amount])
			const left = [...(notes[String(label)] ?? [])].sort((a, b) => (a > b ? -1 : 1))
			for (let taken = 0n; taken < amount; ) taken += left.shift() as bigint
			notes[String(label)] = left
		},
	}
	return { io, burns }
}

const fast = { reads: 3, pauseMs: 0 }

describe("the ragequit sweep", () => {
	it("burns every label the wallet counted, reading a label again while its notes disagree with its count", async () => {
		const h = holder({ 1: [3n, 2n], 2: [2n] }, { 1: [[]] })
		const counted = countedByLabel([
			{ label: 1n, origin: 0, balance: 5n },
			{ label: 2n, origin: 1, balance: 2n },
			{ label: 3n, origin: 0, balance: 0n },
		])
		await sweepLabels(h.io, counted, fast)
		expect(h.burns).toEqual([
			[1n, 5n],
			[2n, 2n],
		])
	})

	it("fails when a label's notes never total its count, or a landed burn never leaves them", async () => {
		await expect(sweepLabels(holder({ 1: [3n] }).io, new Map([[1n, 5n]]), fast)).rejects.toThrow(/^NOTES_NOT_SYNCED/)
		const stuck = holder({ 1: [5n] })
		stuck.io.burn = async () => {}
		await expect(sweepLabels(stuck.io, new Map([[1n, 5n]]), fast)).rejects.toThrow(/^RPC_INCONSISTENT/)
	})
})
