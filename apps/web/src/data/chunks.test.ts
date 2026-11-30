import { describe, expect, test } from "vitest"
import { assertSpendable, ragequitChunks, singleCallAmounts } from "./chunks"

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
