import { combineRoots } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import { type DecideInput, decide, L1_CEILING_MARGIN, MAX_HELD_ROOT_AGE_SEC, type SkipReason } from "./decide"

const record = {
	sequence: 4n,
	poolRoot: 11n,
	birthRoot: 0n,
	l1Block: 100n,
	rootTime: 5_000n,
	root: combineRoots(11n, 0n),
	poolSize: 3n,
	birthSize: 0n,
}
const base: DecideInput = {
	record,
	aztecTime: 5_400n,
	e: { number: 120n, hash: "0x01", timestamp: 5_240n },
	l1Ceiling: 120n,
	poolRoot: 11n,
	birthRoot: 0n,
	poolSize: 3n,
	birthSize: 0n,
	lastReadTime: 5_100n,
	lastChangeReadTime: null,
	listCadenceSec: 0n,
	removes: false,
	postNow: false,
	inclusionMarginSec: 144n,
}
const reasonOf = (i: Partial<DecideInput>) => {
	const d = decide({ ...base, ...i })
	return d.post ? "post" : d.reason
}

describe("decide", () => {
	it("posts a changed root as the next sequence at the selected block", () => {
		expect(decide({ ...base, poolRoot: 12n, poolSize: 4n, lastReadTime: base.aztecTime })).toEqual({
			post: true,
			args: { sequence: 5n, poolRoot: 12n, birthRoot: 0n, l1Block: 120n, rootTime: 5_240n, poolSize: 4n, birthSize: 0n },
		})
		expect(reasonOf({ birthRoot: 9n, birthSize: 1n, lastReadTime: base.aztecTime })).toBe("post")
	})

	it("heartbeats on chain time since the last landed read, and only on a newer Ethereum block", () => {
		expect(reasonOf({ lastReadTime: base.aztecTime - 300n })).toBe("post")
		expect(reasonOf({ lastReadTime: base.aztecTime - 299n })).toBe("unchanged")
		expect(reasonOf({ lastReadTime: null })).toBe("post")
		expect(reasonOf({ lastReadTime: null, e: { ...base.e, number: 100n, timestamp: 5_000n } })).toBe("unchanged")
	})

	it("holds a list change until listCadenceSec of chain time since the last change post's read, heartbeats with it", () => {
		const held = { listCadenceSec: 600n, lastChangeReadTime: base.aztecTime - 599n }
		expect(reasonOf({ ...held, poolRoot: 12n, poolSize: 4n })).toBe("list_held")
		expect(reasonOf({ ...held, birthRoot: 9n, birthSize: 1n, lastReadTime: null })).toBe("list_held")
		expect(reasonOf({ ...held, poolRoot: 12n, poolSize: 4n, lastChangeReadTime: base.aztecTime - 600n })).toBe("post")
		expect(reasonOf({ ...held, poolRoot: 12n, poolSize: 4n, lastChangeReadTime: null })).toBe("post")
		expect(reasonOf({ ...held, poolRoot: 12n, poolSize: 4n, listCadenceSec: 0n })).toBe("post")
		// No cadence posts at once even when the pinned block reads earlier than the last change's.
		expect(reasonOf({ ...held, poolRoot: 12n, poolSize: 4n, listCadenceSec: 0n, lastChangeReadTime: base.aztecTime + 72n })).toBe(
			"post",
		)
		expect(reasonOf({ ...held, poolRoot: 12n, poolSize: 4n, postNow: true })).toBe("post")
		// A change that drops a leaf the record holds is a revocation: it posts at once.
		expect(reasonOf({ ...held, poolRoot: 12n, poolSize: 2n, removes: true })).toBe("post")
		expect(reasonOf({ ...held, birthRoot: 9n, birthSize: 1n, lastReadTime: null, removes: true })).toBe("post")
		// A record whose root is 1200 s old takes the change at once, cadence or not.
		const aged = (rootTime: bigint) => reasonOf({ ...held, poolRoot: 12n, poolSize: 4n, record: { ...record, rootTime } })
		expect(MAX_HELD_ROOT_AGE_SEC).toBe(1_200n)
		expect(aged(base.aztecTime - 1_199n)).toBe("list_held")
		expect(aged(base.aztecTime - 1_200n)).toBe("post")
		// Unchanged lists still heartbeat on their own clock.
		expect(reasonOf({ ...held, lastReadTime: base.aztecTime - 300n })).toBe("post")
	})

	it("refuses a block more than the margin past the one that carried the Aztec block's checkpoint, after a reset too", () => {
		const cleared = { ...record, poolRoot: 0n, birthRoot: 0n, l1Block: 0n, rootTime: 0n, root: 0n, poolSize: 0n, birthSize: 0n }
		expect(L1_CEILING_MARGIN).toBe(32n)
		// The selected block is 120: 32 past 88 posts, 33 past 87 does not.
		for (const r of [record, cleared]) {
			expect(reasonOf({ record: r, lastReadTime: null, l1Ceiling: 88n })).toBe("post")
			expect(reasonOf({ record: r, lastReadTime: null, l1Ceiling: 87n })).toBe("l1_block_ahead")
		}
		// Ahead of the cadence: a change inside it is refused there, never held at that block.
		const held = { poolRoot: 12n, poolSize: 4n, listCadenceSec: 600n, lastChangeReadTime: base.aztecTime - 1n }
		expect(reasonOf({ ...held, l1Ceiling: 88n })).toBe("list_held")
		expect(reasonOf({ ...held, l1Ceiling: 87n })).toBe("l1_block_ahead")
	})

	it("mirrors every post_root assertion before sending", () => {
		const rows: [string, Partial<DecideInput>, SkipReason][] = [
			["zero pool root", { poolRoot: 0n }, "zero_pool_root"],
			["l1 block regressed", { poolRoot: 12n, e: { ...base.e, number: 99n } }, "record_ahead"],
			["root time regressed", { poolRoot: 12n, e: { ...base.e, timestamp: 4_999n } }, "root_time_regressed"],
			["new time on same block", { poolRoot: 12n, e: { ...base.e, number: 100n } }, "new_time_on_same_block"],
			["root time in the future", { e: { ...base.e, timestamp: 5_401n } }, "root_time_in_future"],
			["observation too old at inclusion", { aztecTime: 5_240n + 1_800n - 143n }, "lag"],
			["sequence at its limit", { record: { ...record, sequence: 2n ** 64n - 1n } }, "sequence_overflow"],
			["zero pool size", { poolSize: 0n }, "zero_pool_size"],
			["birth size without root", { birthSize: 1n }, "birth_size_disagrees"],
			["birth root without size", { birthRoot: 9n }, "birth_size_disagrees"],
			["pool list past 2^18", { poolSize: 2n ** 18n + 1n }, "size_too_large"],
			["birth list past 2^18", { birthRoot: 9n, birthSize: 2n ** 18n + 1n }, "size_too_large"],
		]
		for (const [name, input, reason] of rows) expect(reasonOf({ lastReadTime: null, ...input }), name).toBe(reason)
		expect(reasonOf({ lastReadTime: null, aztecTime: 5_240n + 1_800n - 144n })).toBe("post")
		// The tick's own time since its read counts toward the lag, by whole seconds.
		expect(reasonOf({ lastReadTime: null, aztecTime: 5_240n + 1_800n - 144n - 5n, tickElapsedSec: 5n })).toBe("post")
		expect(reasonOf({ lastReadTime: null, aztecTime: 5_240n + 1_800n - 144n - 5n, tickElapsedSec: 6n })).toBe("lag")
		expect(reasonOf({ poolRoot: 12n, e: { ...base.e, number: 100n, timestamp: 5_000n } })).toBe("post")
		// post_root allows a root time equal to its block's time and lists of exactly 2^18.
		expect(reasonOf({ lastReadTime: null, e: { ...base.e, timestamp: base.aztecTime } })).toBe("post")
		expect(reasonOf({ poolSize: 2n ** 18n, birthRoot: 9n, birthSize: 2n ** 18n })).toBe("post")
	})

	it("postNow posts a changed root or a newer Ethereum block, and otherwise says why not", () => {
		expect(reasonOf({ postNow: true, lastReadTime: base.aztecTime })).toBe("post")
		const sameBlock = { ...base.e, number: 100n, timestamp: 5_000n }
		expect(reasonOf({ postNow: true, e: sameBlock })).toBe("no_newer_block")
		expect(reasonOf({ postNow: true, e: sameBlock, poolRoot: 12n })).toBe("post")
	})
})
