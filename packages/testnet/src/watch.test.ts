import { type AspSnapshot, type RootRecord, registryRoot } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { olderGeneration, stillCanonical, watchFields, watchLists } from "./watch"
import { treeGeneration } from "./test-support"

// A one-leaf list's root is its leaf, so these snapshots verify without a hash. A record's root is its
// list's unless given.
const record = (o: Partial<RootRecord> = {}): RootRecord => {
	const r = {
		sequence: 4n,
		poolRoot: 5n,
		l1Block: 10n,
		rootTime: 1_700_000_000n,
		priorRoot: 0n,
		poolSize: 1n,
		...o,
	}
	return { ...r, root: o.root ?? registryRoot(r.poolRoot) }
}
const snapshot = (o: Partial<AspSnapshot> = {}): AspSnapshot => ({ sequence: 4n, poolRoot: 5n, poolLeaves: [5n], ...o })

describe("the list watch", () => {
	it("passes the record's own snapshot, and reports its sequence and pool size", () => {
		expect(() => watchLists(record(), snapshot())).not.toThrow()
		expect(watchFields(record())).toEqual({ sequence: 4n, poolSize: 1n })
	})

	it("refuses a snapshot that is not the record's: another sequence, root or length, or a root the registry does not store", () => {
		expect(() => watchLists(record({ sequence: 5n }), snapshot())).toThrow(/sequence/)
		expect(() => watchLists(record(), snapshot({ poolRoot: 8n, poolLeaves: [8n] }))).toThrow("RootMismatch: poolRoot")
		expect(() => watchLists(record(), snapshot({ poolLeaves: [6n] }))).toThrow("RootMismatch: poolRoot")
		expect(() => watchLists(record({ poolSize: 2n }), snapshot())).toThrow(/SizeMismatch/)
		expect(() => watchLists(record({ root: 99n }), snapshot())).toThrow("RootMismatch: root")
	})

	it("reads a file this tree made, and refuses one of another tree's classes", async () => {
		const ours = await treeGeneration()
		expect(await olderGeneration(ours as never)).toBeUndefined()
		const older = { ...ours, expected: { tokenClassId: `0x${"01".repeat(32)}` } }
		expect(await olderGeneration(older as never)).toMatch(
			/^the list watch reads this tree's generation only: expected\.tokenClassId 0x0101/,
		)
	})

	it("knows the record's block only while the node serves that hash at its height", async () => {
		const at = { number: 40, hash: `0x${"0a".repeat(32)}` }
		const serving = (hash?: string) => ({
			getBlockData: async () => (hash === undefined ? undefined : { blockHash: { toString: () => hash } }),
		})
		expect(await stillCanonical(serving(at.hash) as never, at)).toBe(true)
		expect(await stillCanonical(serving(`0x${"0b".repeat(32)}`) as never, at)).toBe(false)
		expect(await stillCanonical(serving() as never, at)).toBe(false)
	})
})
