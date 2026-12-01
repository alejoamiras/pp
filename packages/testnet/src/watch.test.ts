import type { EventCursor } from "@aztec-labs/aztec.js/events"
import { type AspSnapshot, MAX_LEAVES, type RootRecord } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { birthBound, birthHeadroom, countShields, listOverlap, type ShieldLogIo } from "./watch"

// A one-leaf list's root is its leaf, so these snapshots verify without a hash.
const record = (o: Partial<RootRecord> = {}): RootRecord => ({
	sequence: 4n,
	root: 99n,
	poolRoot: 5n,
	birthRoot: 6n,
	l1Block: 10n,
	rootTime: 1_700_000_000n,
	poolSize: 1n,
	birthSize: 1n,
	...o,
})
const snapshot = (o: Partial<AspSnapshot> = {}): AspSnapshot => ({
	sequence: 4n,
	poolRoot: 5n,
	birthRoot: 6n,
	poolLeaves: [5n],
	birthLeaves: [6n],
	...o,
})

/** Pages of `counts` logs, each but the last pointing at the next. */
function pages(counts: number[], served = true): ShieldLogIo & { throughs: number[] } {
	const throughs: number[] = []
	let i = 0
	return {
		throughs,
		hasBlock: async (n) => served && n === 1,
		page: async (through, after) => {
			throughs.push(through)
			if ((after === undefined) !== (i === 0)) throw new Error("the cursor was not followed")
			const count = counts[i] as number
			i += 1
			return { count, next: i < counts.length ? ({ page: i } as unknown as EventCursor) : undefined }
		},
	}
}

describe("the list watch", () => {
	it("reports a leaf in both lists, and nothing for disjoint ones", () => {
		const both = { poolRoot: 7n, birthRoot: 7n }
		expect(listOverlap(record(both), snapshot({ ...both, poolLeaves: [7n], birthLeaves: [7n] }))).toEqual([7n])
		expect(listOverlap(record(), snapshot())).toEqual([])
	})

	it("refuses a snapshot that is not the record's: another sequence, root or length", () => {
		expect(() => listOverlap(record({ sequence: 5n }), snapshot())).toThrow(/sequence/)
		expect(() => listOverlap(record({ birthRoot: 8n }), snapshot())).toThrow(/RootMismatch/)
		expect(() => listOverlap(record(), snapshot({ birthRoot: 8n }))).toThrow(/RootMismatch/)
		expect(() => listOverlap(record({ birthSize: 2n }), snapshot())).toThrow(/SizeMismatch/)
	})

	it("counts shields through the record's block across pages, and alarms on more births than shields", async () => {
		const io = pages([2, 0, 1])
		const shields = await countShields(io, 40)
		expect(shields).toEqual({ kind: "counted", count: 3n })
		expect(io.throughs).toEqual([40, 40, 40])
		expect(birthBound(record({ birthSize: 3n }), shields)).toBe("within")
		expect(birthBound(record({ birthSize: 4n }), shields)).toBe("over")
	})

	it("is indeterminate, never within, when the node serves no block 1 or a read fails", async () => {
		const unserved = await countShields(pages([0], false), 40)
		expect(unserved).toEqual({ kind: "indeterminate", reason: "the node serves no block 1" })
		const failing: ShieldLogIo = { hasBlock: async () => true, page: async () => Promise.reject(new Error("pruned\nstack")) }
		const failed = await countShields(failing, 40)
		expect(failed).toEqual({ kind: "indeterminate", reason: "pruned" })
		expect(birthBound(record({ birthSize: 0n }), failed)).toBe("indeterminate")
	})

	it("gives the births the list can still take", () => {
		expect(birthHeadroom(record({ birthSize: 10n }))).toBe(BigInt(MAX_LEAVES) - 10n)
	})
})
