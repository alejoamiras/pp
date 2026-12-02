import { describe, expect, test } from "vitest"
import {
	ACCOUNT_INIT_NULLIFIERS,
	assertSpendable,
	exitFits,
	fitsOneTx,
	MAX_EXIT_LABELS_PER_TX,
	MAX_NOTES_PER_BURN,
	type PartShape,
	partShape,
	ragequitChunks,
	singleCallAmounts,
	TX_NULLIFIER_BUDGET,
	txNullifiers,
	worstHandshakes,
} from "./chunks"

describe("ragequit chunks", () => {
	test("take only descending prefixes of at most 8 whole notes, never rounding", () => {
		expect(ragequitChunks([4n, 10n, 6n])).toEqual([20n])
		expect(ragequitChunks([4n, 10n, 6n], 16n)).toEqual([16n])
		expect(() => ragequitChunks([4n, 10n, 6n], 6n)).toThrow(expect.objectContaining({ code: "NO_EXACT_CHUNKS" }))
		expect(() => ragequitChunks([4n, 10n, 6n], 21n)).toThrow(expect.objectContaining({ code: "NO_EXACT_CHUNKS" }))
		const ten = Array.from({ length: 10 }, () => 1n)
		expect(ragequitChunks(ten)).toEqual([8n, 2n])
		expect(singleCallAmounts(ten)).toEqual([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n])
	})

	test("an empty note is no note: it adds no call, no chunk and no amount, and exactly 8 notes are one call", () => {
		const eight = Array.from({ length: 8 }, () => 1n)
		expect([ragequitChunks([...eight, 0n]), ragequitChunks([1n], 1n), singleCallAmounts([5n, 0n])]).toEqual([[8n], [1n], [5n]])
		// With no note, no spend passes the cap.
		expect(() => assertSpendable([], 1n)).toThrow(expect.objectContaining({ code: "OVER_NOTE_CAP" }))
	})

	test("stops at the first prefix past the token's u128 total, whatever the wallet reports", () => {
		const max = (1n << 128n) - 1n
		expect(singleCallAmounts([max - 2n, 2n])).toEqual([max - 2n, max])
		// The token takes the 5 before the 2, so no call takes more than the first note.
		expect(singleCallAmounts([max - 2n, 5n, 2n])).toEqual([max - 2n])
		expect(() => assertSpendable([max - 2n, 5n], max)).toThrow(expect.objectContaining({ code: "OVER_NOTE_CAP" }))
	})
})

const parts = (...groups: [count: number, notes: number, change: 0 | 1][]): PartShape[] =>
	groups.flatMap(([count, notes, change]) => Array.from({ length: count }, () => ({ notes, change })))

describe("the nullifier rule", () => {
	test("takes the token's notes: largest first until covered, at most 8, change past the amount", () => {
		expect(partShape([10n, 30n, 20n], 30n)).toEqual({ notes: 1, change: 0 })
		expect(partShape([10n, 30n, 20n], 45n)).toEqual({ notes: 2, change: 1 })
		expect(partShape([10n, 0n, 30n, 20n], 60n)).toEqual({ notes: 3, change: 0 })
		expect(
			partShape(
				Array.from({ length: 9 }, () => 1n),
				8n,
			),
		).toEqual({ notes: 8, change: 0 })
		// Past what one call takes, as `assertSpendable` refuses it.
		expect([
			partShape(
				Array.from({ length: 9 }, () => 1n),
				9n,
			),
			partShape([5n], 0n),
			partShape([], 1n),
		]).toEqual([null, null, null])
		const max = (1n << 128n) - 1n
		expect(partShape([max - 2n, 5n, 2n], max)).toBeNull()
	})

	// A cold pair's later handshakes squash, so a cold pair lands one.
	test.each([
		["6 labels of 8, warm", parts([6, 8, 1]), 0, 61],
		["6 labels of 8, a pair another app opened", parts([6, 8, 1]), 1, 62],
		["4 of 4 notes and 4 of 3, both pairs cold", parts([4, 4, 1], [4, 3, 1]), 2, 47],
		["5 labels of 8, both pairs cold", parts([5, 8, 1]), 2, 53],
	] as const)("matches a count the TXE lands: %s", (_, shape, landedHandshakes, want) => {
		expect(txNullifiers(shape, landedHandshakes, 0)).toBe(want)
	})

	test.each([
		["5 of 8 notes with change", parts([5, 8, 1]), 63, true],
		["6 of 8 notes with change", parts([6, 8, 1]), 75, false],
		["6 of 8 notes, exact", parts([6, 8, 0]), 63, true],
		["5 exact parts of 8 notes and a 6-note one with change", parts([5, 8, 0], [1, 6, 1]), 63, true],
		["5 exact parts of 8 notes and a 7-note one with change", parts([5, 8, 0], [1, 7, 1]), 64, false],
		["4 of 4 notes and 4 of 3, all with change", parts([4, 4, 1], [4, 3, 1]), 63, true],
		["5 of 4 notes and 3 of 3, all with change", parts([5, 4, 1], [3, 3, 1]), 64, false],
		["6 of 4 notes and 2 of 3, all with change", parts([6, 4, 1], [2, 3, 1]), 65, false],
		["9 parts of 1 note", parts([9, 1, 0]), 30, false],
	] as const)("at the worst case: %s", (_, shape, count, fits) => {
		expect(txNullifiers(shape, worstHandshakes(shape), ACCOUNT_INIT_NULLIFIERS)).toBe(count)
		expect(fitsOneTx(shape)).toBe(fits)
	})

	test("only the entrypoint's calls bind a transaction of exits or unshields: its widest, every label 8 notes with change, stays in budget", () => {
		// Each label's notes, then its change's delivery and that delivery's handshake, in the account's first transaction.
		const widest = MAX_EXIT_LABELS_PER_TX * (MAX_NOTES_PER_BURN + 2) + 1 + ACCOUNT_INIT_NULLIFIERS
		expect(widest).toBeLessThanOrEqual(TX_NULLIFIER_BUDGET)
		expect([exitFits(parts([MAX_EXIT_LABELS_PER_TX, 8, 1])), exitFits(parts([MAX_EXIT_LABELS_PER_TX + 1, 1, 0]))]).toEqual([
			true,
			false,
		])
	})
})
