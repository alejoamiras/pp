import { validityLogCountV1 } from "@pp/bridge-spec"
import { describe, expect, test } from "vitest"
import {
	ACCOUNT_INIT_NULLIFIERS,
	assertSpendable,
	claimsPerTx,
	exitFits,
	fitsOneTx,
	inPairs,
	MAX_EXIT_LABELS_PER_TX,
	MAX_NOTES_PER_BURN,
	type PartShape,
	partShape,
	ragequitChunks,
	sendsAsPair,
	singleCallAmounts,
	TX_NULLIFIER_BUDGET,
	TX_PRIVATE_LOG_BUDGET,
	txNullifiers,
	txPrivateLogs,
	worstHandshakes,
} from "./chunks"
import { CLAIMS_PER_TX } from "../target"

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

describe("claims per transaction", () => {
	// Fails if a claim batch whose S1 adds `emit_validity` asks the entrypoint for a sixth call, which it refuses past the handoff.
	test("leave room for the S1's call where claims publish one, and this build's follow its target", () => {
		expect([claimsPerTx(false), claimsPerTx(true)]).toEqual([4, 3])
		expect(CLAIMS_PER_TX).toBe(4)
	})
})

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

	// A cold pair's later handshakes squash, so a cold recipient lands one.
	test.each([
		["6 labels of 8, warm", parts([6, 8, 1]), 0, 55],
		["6 labels of 8, a pair another app opened", parts([6, 8, 1]), 1, 56],
		["3 of 6 notes and 5 of 5, the recipient cold", parts([3, 6, 1], [5, 5, 1]), 1, 53],
		["5 labels of 8, the recipient cold", parts([5, 8, 1]), 1, 47],
	] as const)("matches a count the TXE lands: %s", (_, shape, landedHandshakes, want) => {
		expect(txNullifiers(shape, landedHandshakes, 0)).toBe(want)
	})

	test.each([
		["5 of 8 notes and a 7-note one, all with change", parts([5, 8, 1], [1, 7, 1]), 62, true],
		["6 of 8 notes with change", parts([6, 8, 1]), 63, false],
		["6 of 8 notes, exact", parts([6, 8, 0]), 63, false],
		["6 parts of 7 notes and a 3-note one", parts([6, 7, 1], [1, 3, 1]), 62, true],
		["6 parts of 7 notes and a 4-note one", parts([6, 7, 1], [1, 4, 1]), 63, false],
		["3 of 6 notes and 5 of 5, all with change", parts([3, 6, 1], [5, 5, 1]), 62, true],
		["4 of 6 notes and 4 of 5, all with change", parts([4, 6, 1], [4, 5, 1]), 63, false],
		["9 parts of 1 note", parts([9, 1, 0]), 30, false],
	] as const)("at the worst case: %s", (_, shape, count, fits) => {
		expect(txNullifiers(shape, worstHandshakes(shape), ACCOUNT_INIT_NULLIFIERS)).toBe(count)
		expect(fitsOneTx(shape)).toBe(fits)
	})

	test("only the entrypoint's calls bind a transaction of exits or unshields: its widest, every label 8 notes with change, stays in budget", () => {
		// Each label's notes and two more, in the account's first transaction: room to spare, as change spends no nullifier.
		const widest = MAX_EXIT_LABELS_PER_TX * (MAX_NOTES_PER_BURN + 2) + 1 + ACCOUNT_INIT_NULLIFIERS
		expect(widest).toBeLessThanOrEqual(TX_NULLIFIER_BUDGET)
		expect([exitFits(parts([MAX_EXIT_LABELS_PER_TX, 8, 1])), exitFits(parts([MAX_EXIT_LABELS_PER_TX + 1, 1, 0]))]).toEqual([
			true,
			false,
		])
	})
})

describe("the private-log rule", () => {
	// labelled_token's TXE `labels_eight_slots_first_contact_logs`: 25 logs before any S1.
	test("counts a send's deliveries as the token's widest send measures them, then its S1", () => {
		const widest = parts([8, 1, 1])
		const s1 = validityLogCountV1({
			requiredNullifiers: txNullifiers(widest, worstHandshakes(widest), ACCOUNT_INIT_NULLIFIERS),
			siloedNoteHashes: 16,
			exitMessageHashes: 0,
		})
		expect(txPrivateLogs(widest)).toBe(25 + s1)
	})

	test("never binds before the nullifier rule: every send it lets through fits, S1 included", () => {
		for (let count = 1; count <= 8; count++)
			for (let notes = 1; notes <= 8; notes++)
				for (const change of [0, 1] as const) {
					const shape = parts([count, notes, change])
					if (txNullifiers(shape, worstHandshakes(shape), ACCOUNT_INIT_NULLIFIERS) > TX_NULLIFIER_BUDGET) continue
					expect(txPrivateLogs(shape), `${count}x${notes}+${change}`).toBeLessThanOrEqual(TX_PRIVATE_LOG_BUDGET)
					expect(fitsOneTx(shape)).toBe(true)
				}
	})
})

describe("pair calls", () => {
	test("take a transaction's parts two to a call in order, and alone where a pair's total would pass a u128", () => {
		const of = (...amounts: bigint[]) => inPairs(amounts.map((amount) => ({ amount }))).map((call) => call.map((p) => p.amount))
		expect([of(1n, 2n, 3n), of(1n, 2n, 3n, 4n)]).toEqual([
			[[1n, 2n], [3n]],
			[
				[1n, 2n],
				[3n, 4n],
			],
		])
		const half = 1n << 127n
		expect(of(half, half, 1n, half - 1n)).toEqual([[half], [half, 1n], [half - 1n]])
	})

	test("a send pairs only two labels, and a note of zero takes no slot", () => {
		const tens = (n: number) => Array.from({ length: n }, () => 10n)
		expect(sendsAsPair([[...tens(6), 0n, 0n], tens(6)])).toBe(true)
		expect([sendsAsPair([tens(1)]), sendsAsPair([tens(1), tens(1), tens(1)])]).toEqual([false, false])
	})
})
