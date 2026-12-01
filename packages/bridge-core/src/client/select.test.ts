import type { NoteStatus, PoolNoteView } from "@pp/pool-client"
import { describe, expect, it } from "vitest"
import { ASSET } from "../test/client-fakes"
import { bridgeableMax, MAX_BATCH, type Selection, type SelectionInput, selectBridgeNotes } from "./select"

const OTHER = "0x00000000000000000000000000000000000000c4"

const note = (commitment: bigint, value: bigint, status: NoteStatus = "approved", asset: string = ASSET): PoolNoteView => ({
	commitment,
	label: commitment + 1000n,
	value,
	asset: asset as PoolNoteView["asset"],
	status,
})

const input = (notes: PoolNoteView[], o: Partial<SelectionInput> = {}): SelectionInput => ({
	notes,
	asset: ASSET,
	busy: new Set(),
	capacity: 10_000n,
	maxBatch: MAX_BATCH,
	...o,
})

const picks = (s: Selection) => (s.ok ? s.picks.map((p) => [p.note, p.amount]) : s.code)

describe("selectBridgeNotes", () => {
	const four = [note(1n, 30n), note(2n, 100n), note(3n, 50n), note(4n, 60n)]

	it.each([
		["one note covers the amount: the smallest that does", four, 55n, [[4n, 55n]]],
		[
			"three notes, the smallest covering note last",
			four,
			190n,
			[
				[2n, 100n],
				[4n, 60n],
				[1n, 30n],
			],
		],
		[
			"an exact sum takes every note whole",
			four,
			240n,
			[
				[2n, 100n],
				[4n, 60n],
				[3n, 50n],
				[1n, 30n],
			],
		],
		[
			"equal values tie by commitment",
			[note(9n, 50n), note(8n, 50n)],
			70n,
			[
				[8n, 50n],
				[9n, 20n],
			],
		],
	] as const)("%s", (_, notes, amount, expected) => {
		expect(picks(selectBridgeNotes(input([...notes]), amount))).toEqual(expected)
	})

	it("sends revoked, pending, inactive, exiting, busy and other-asset notes to left, and drops spent, exited and empty ones", () => {
		const s = selectBridgeNotes(
			input(
				[
					note(1n, 10n, "revoked"),
					note(2n, 10n, "pending"),
					note(3n, 10n, "inactive"),
					note(4n, 10n, "exiting"),
					note(5n, 10n),
					note(6n, 10n, "approved", OTHER),
					note(7n, 10n, "spent"),
					note(8n, 10n, "exited"),
					note(9n, 0n),
					note(10n, 40n),
				],
				{ busy: new Set([5n]) },
			),
			40n,
		)
		expect(s).toEqual({
			ok: true,
			picks: [{ note: 10n, amount: 40n }],
			left: [
				{ note: 1n, why: "not-approved" },
				{ note: 2n, why: "not-approved" },
				{ note: 3n, why: "not-approved" },
				{ note: 4n, why: "busy" },
				{ note: 5n, why: "busy" },
				{ note: 6n, why: "other-asset" },
			],
		})
	})

	it("refuses an amount that needs more than maxBatch notes, and names the notes past the batch", () => {
		const five = [1n, 2n, 3n, 4n, 5n].map((c) => note(c, 10n))
		expect(selectBridgeNotes(input(five), 50n)).toEqual({
			ok: false,
			code: "OVER_BRIDGEABLE",
			max: 40n,
			left: [{ note: 5n, why: "over-batch" }],
		})
		expect(picks(selectBridgeNotes(input(five, { maxBatch: 2 }), 20n))).toEqual([
			[1n, 10n],
			[2n, 10n],
		])
	})

	it("takes the last pick from past the batch's largest notes when a smaller one covers, and leaves it out of over-batch", () => {
		expect(selectBridgeNotes(input([note(1n, 100n), note(2n, 60n)], { maxBatch: 1 }), 55n)).toEqual({
			ok: true,
			picks: [{ note: 2n, amount: 55n }],
			left: [],
		})
		const five = [note(1n, 100n), note(2n, 90n), note(3n, 80n), note(4n, 70n), note(5n, 20n)]
		expect(selectBridgeNotes(input(five), 15n)).toEqual({ ok: true, picks: [{ note: 5n, amount: 15n }], left: [] })
		expect(selectBridgeNotes(input(five), 115n)).toEqual({
			ok: true,
			picks: [
				{ note: 1n, amount: 100n },
				{ note: 5n, amount: 15n },
			],
			left: [],
		})
		expect(selectBridgeNotes(input(five), 75n)).toMatchObject({ left: [{ note: 5n, why: "over-batch" }] })
	})

	it("caps at the portal's capacity, exactly at it included", () => {
		expect(selectBridgeNotes(input(four, { capacity: 99n }), 100n)).toMatchObject({ ok: false, code: "OVER_BRIDGEABLE", max: 99n })
		expect(picks(selectBridgeNotes(input(four, { capacity: 99n }), 99n))).toEqual([[2n, 99n]])
	})

	it("refuses zero and below, and says when nothing is bridgeable", () => {
		expect(selectBridgeNotes(input(four), 0n)).toMatchObject({ ok: false, code: "INVALID_AMOUNT", max: 240n })
		expect(selectBridgeNotes(input(four), -1n)).toMatchObject({ ok: false, code: "INVALID_AMOUNT" })
		expect(selectBridgeNotes(input([note(1n, 10n, "revoked")]), 5n)).toMatchObject({ ok: false, code: "NOTHING_BRIDGEABLE", max: 0n })
		expect(selectBridgeNotes(input(four, { capacity: 0n }), 5n)).toMatchObject({ ok: false, code: "NOTHING_BRIDGEABLE", max: 0n })
	})

	it("clamps maxBatch to 1..MAX_BATCH", () => {
		const six = [1n, 2n, 3n, 4n, 5n, 6n].map((c) => note(c, 10n))
		expect(bridgeableMax(input(six, { maxBatch: 9 }))).toBe(40n)
		expect(bridgeableMax(input(six, { maxBatch: 0 }))).toBe(10n)
		expect(bridgeableMax(input(six, { maxBatch: Number.NaN }))).toBe(10n)
	})
})
