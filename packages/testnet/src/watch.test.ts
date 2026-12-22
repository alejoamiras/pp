import type { EventCursor } from "@aztec-labs/aztec.js/events"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { type AspSnapshot, combineRoots, MAX_LEAVES, type RootRecord } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import {
	birthBound,
	birthHeadroom,
	birthShortfall,
	countLogs,
	type LogCount,
	type LogIo,
	listOverlap,
	liveBirthLogs,
	stillCanonical,
	type Watch,
	watchLists,
} from "./watch"

// A one-leaf list's root is its leaf, so these snapshots verify without a hash. A record's root is its
// lists' unless given.
const record = (o: Partial<RootRecord> = {}): RootRecord => {
	const r = {
		sequence: 4n,
		poolRoot: 5n,
		birthRoot: 6n,
		l1Block: 10n,
		rootTime: 1_700_000_000n,
		priorRoot: 0n,
		poolSize: 1n,
		birthSize: 1n,
		...o,
	}
	return { ...r, root: o.root ?? combineRoots(r.poolRoot, r.birthRoot) }
}
const snapshot = (o: Partial<AspSnapshot> = {}): AspSnapshot => ({
	sequence: 4n,
	poolRoot: 5n,
	birthRoot: 6n,
	poolLeaves: [5n],
	birthLeaves: [6n],
	...o,
})

/** Pages of `counts` logs, each but the last pointing at the next; a page is served only after its own cursor. */
function pages(counts: number[], served = true): LogIo & { throughs: number[] } {
	const throughs: number[] = []
	const cursors = counts.map((_, i) => ({ page: i }) as unknown as EventCursor)
	return {
		throughs,
		hasBlock: async (n) => served && n === 1,
		page: async (through, after) => {
			throughs.push(through)
			const i = after === undefined ? 0 : cursors.indexOf(after) + 1
			if (i === 0 && after !== undefined) throw new Error("not a cursor this reader gave")
			return { count: counts[i] as number, next: i + 1 < counts.length ? cursors[i] : undefined }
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
		expect(() => listOverlap(record({ root: 99n }), snapshot())).toThrow("RootMismatch: root")
	})

	it("counts logs through the record's block across pages, and alarms on more births than shields and payments", async () => {
		const io = pages([2, 0, 1])
		const shields = await countLogs(io, 40)
		expect(shields).toEqual({ kind: "counted", count: 3n })
		expect(io.throughs).toEqual([40, 40, 40])
		const payments = (count: bigint): LogCount => ({ kind: "counted", count })
		expect(birthBound(record({ birthSize: 3n }), shields, payments(0n))).toBe("within")
		expect(birthBound(record({ birthSize: 4n }), shields, payments(0n))).toBe("over")
		expect(birthBound(record({ birthSize: 4n }), shields, payments(1n))).toBe("within")
	})

	it("watches a record: its overlap, each history counted through its block, the bound and the headroom", async () => {
		const both = { poolRoot: 7n, birthRoot: 7n }
		const io = { shields: pages([2, 1]), payments: pages([1]) }
		const w = await watchLists(io, record(both), 40, snapshot({ ...both, poolLeaves: [7n], birthLeaves: [7n] }))
		expect(w).toEqual({
			overlap: [7n],
			shields: { kind: "counted", count: 3n },
			payments: { kind: "counted", count: 1n },
			birthBound: "within",
			headroom: BigInt(MAX_LEAVES) - 1n,
		})
		expect([io.shields.throughs, io.payments.throughs]).toEqual([[40, 40], [40]])
	})

	it("is indeterminate, never within, when the node serves no block 1 or a read fails", async () => {
		const unserved = await countLogs(pages([0], false), 40)
		expect(unserved).toEqual({ kind: "indeterminate", reason: "the node serves no block 1" })
		const failing: LogIo = { hasBlock: async () => true, page: async () => Promise.reject(new Error("pruned\nstack")) }
		const failed = await countLogs(failing, 40)
		expect(failed).toEqual({ kind: "indeterminate", reason: "pruned" })
		const none: LogCount = { kind: "counted", count: 0n }
		expect([birthBound(record({ birthSize: 0n }), failed, none), birthBound(record({ birthSize: 0n }), none, failed)]).toEqual([
			"indeterminate",
			"indeterminate",
		])
	})

	it("reads the live logs pinned to the record's block, from block 1 through it", async () => {
		const queries: Record<string, unknown>[] = []
		const node = {
			getBlockData: async () => ({}),
			getPublicLogsByTags: async (q: Record<string, unknown>) => {
				queries.push(q)
				return [[]]
			},
		}
		const at = { number: 40, hash: `0x${"0a".repeat(32)}` }
		const token = `0x${"0b".repeat(32)}`
		const io = liveBirthLogs(node as never, token, at)
		expect(await countLogs(io.shields, 40)).toEqual({ kind: "counted", count: 0n })
		const [q] = queries as { referenceBlock: { number: number; hash: { toString(): string } } }[]
		expect([q?.referenceBlock.number, q?.referenceBlock.hash.toString()]).toEqual([40, at.hash])
		expect(queries[0]).toMatchObject({ fromBlock: 1, toBlock: 41 })
		expect(String(queries[0]?.contractAddress)).toBe(token)
	})

	it("counts a paid request's birth through its own RequestPaid reader, so 2 births over 1 shield and 1 payment pass", async () => {
		const tags: string[] = []
		const log = {
			// The tag, then as many fields as the wider event holds: RequestPaid's five.
			logData: [1n, 2n, 3n, 4n, 5n, 6n].map((v) => new Fr(v)),
			blockNumber: 5,
			txIndexWithinBlock: 0,
			logIndexWithinTx: 0,
			txHash: `0x${"0c".repeat(32)}`,
			blockHash: `0x${"0d".repeat(32)}`,
		}
		const node = {
			getBlockData: async () => ({}),
			// A first page asks by the bare tag, a later one by `{ tag, afterLog }`.
			getPublicLogsByTags: async (q: { tags: unknown[] }) => {
				const t = q.tags[0] as { tag?: unknown; afterLog?: unknown }
				tags.push(String(t.tag ?? t))
				return [t.afterLog === undefined ? [log] : []]
			},
		}
		const io = liveBirthLogs(node as never, `0x${"0b".repeat(32)}`, { number: 40, hash: `0x${"0a".repeat(32)}` })
		const [shields, payments] = [await countLogs(io.shields, 40), await countLogs(io.payments, 40)]
		expect([shields, payments]).toEqual([
			{ kind: "counted", count: 1n },
			{ kind: "counted", count: 1n },
		])
		expect(new Set(tags).size).toBe(2)
		const two = record({ birthSize: 2n })
		const w: Watch = { overlap: [], shields, payments, birthBound: birthBound(two, shields, payments), headroom: 1n }
		expect(birthShortfall(two, w, 40)).toBeUndefined()
	})

	it("counts every live shield from a node whose pages are shorter than aztec.js's, ending only at an empty page", async () => {
		const shields = [0, 1, 2].map((i) => ({
			logData: [1n, 2n, 3n, 4n].map((v) => new Fr(v)),
			blockNumber: 5,
			txIndexWithinBlock: 0,
			logIndexWithinTx: i,
			txHash: `0x${"0c".repeat(32)}`,
			blockHash: `0x${"0d".repeat(32)}`,
		}))
		let reads = 0
		const node = {
			getBlockData: async () => ({}),
			getPublicLogsByTags: async (q: { tags: (object | { afterLog: { logIndexWithinTx: number } })[] }) => {
				reads++
				const t = q.tags[0]!
				const from = "afterLog" in t ? t.afterLog.logIndexWithinTx : -1
				return [shields.filter((s) => s.logIndexWithinTx > from).slice(0, 1)]
			},
		}
		const io = liveBirthLogs(node as never, `0x${"0b".repeat(32)}`, { number: 40, hash: `0x${"0a".repeat(32)}` })
		expect(await countLogs(io.shields, 40)).toEqual({ kind: "counted", count: 3n })
		expect(reads).toBe(4)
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

	it("ends a check on more births than shields and payments or on a history not served whole, as verify-deployment and the canary do", () => {
		const one: LogCount = { kind: "counted", count: 1n }
		const unserved: LogCount = { kind: "indeterminate", reason: "the node serves no block 1" }
		const w = (shields: LogCount, payments: LogCount = one, size = 1n): Watch => {
			const bound = birthBound(record({ birthSize: size }), shields, payments)
			return { overlap: [], shields, payments, birthBound: bound, headroom: 1n }
		}
		expect(birthShortfall(record({ birthSize: 2n }), w(one, one, 2n), 40)).toBeUndefined()
		expect(birthShortfall(record({ birthSize: 3n }), w(one, one, 3n), 40)).toEqual({
			kind: "over",
			message: "3 births declared, 1 shields and 1 request payments landed",
		})
		const missing = (event: string) => ({
			kind: "indeterminate",
			message: `no whole ${event} history from block 1 through block 40: the node serves no block 1`,
		})
		expect([birthShortfall(record(), w(unserved), 40), birthShortfall(record(), w(one, unserved), 40)]).toEqual([
			missing("ShieldDebited"),
			missing("RequestPaid"),
		])
	})

	it("gives the births the list can still take", () => {
		expect(birthHeadroom(record({ birthSize: 10n }))).toBe(BigInt(MAX_LEAVES) - 10n)
	})
})
