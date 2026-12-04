import type { NoteStatus, PoolNoteView } from "@pp/pool-client"
import { describe, expect, it } from "vitest"
import { ASSET } from "../test/client-fakes"
import { bridgeableMax, MAX_BATCH, type Selection, type SelectionInput, selectBridgeNotes } from "./select"
import { margins, roomOf } from "./shares"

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
	maxBatch: MAX_BATCH,
	// 1% off each note, rounded up: rooms 99, 59, 49 and 29 for `four`.
	room: (n) => roomOf(n.value, 10_000n),
	...o,
})

const picks = (s: Selection) => (s.ok ? s.picks.map((p) => [p.note, p.amount]) : s.code)

describe("selectBridgeNotes", () => {
	const four = [note(1n, 30n), note(2n, 100n), note(3n, 50n), note(4n, 60n)]

	it.each([
		["one note's room covers the amount: the largest room pays it", four, 55n, [[2n, 55n]]],
		[
			"three notes' room covers it: they share it evenly, each up to its room",
			four,
			190n,
			[
				[2n, 82n],
				[4n, 59n],
				[3n, 49n],
			],
		],
		[
			"an amount equal to a note's value takes a second note, so neither is spent whole",
			four,
			100n,
			[
				[2n, 50n],
				[4n, 50n],
			],
		],
		[
			"past every room, the fewest notes go past it, the rest paying their room",
			four,
			238n,
			[
				[2n, 100n],
				[4n, 60n],
				[3n, 49n],
				[1n, 29n],
			],
		],
		[
			"equal values tie by commitment",
			[note(9n, 50n), note(8n, 50n)],
			70n,
			[
				[8n, 35n],
				[9n, 35n],
			],
		],
	] as const)("%s", (_, notes, amount, expected) => {
		expect(picks(selectBridgeNotes(input([...notes]), amount))).toEqual(expected)
	})

	it("names the picks past their note's room only past the most its notes' room moves", () => {
		expect(selectBridgeNotes(input(four), 236n)).toMatchObject({ exposed: [], undrained: 236n })
		expect(selectBridgeNotes(input(four), 238n)).toMatchObject({ exposed: [2n, 4n], undrained: 236n })
		expect(selectBridgeNotes(input(four), 240n)).toMatchObject({ exposed: [2n, 4n, 3n, 1n] })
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
			30n,
		)
		expect(s).toEqual({
			ok: true,
			picks: [{ note: 10n, amount: 30n }],
			exposed: [],
			undrained: 39n,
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
		expect(picks(selectBridgeNotes(input(five, { maxBatch: 2 }), 18n))).toEqual([
			[1n, 9n],
			[2n, 9n],
		])
	})

	it("leaves the usable notes past the batch's largest out as over-batch unless picked", () => {
		expect(selectBridgeNotes(input([note(1n, 100n), note(2n, 60n)], { maxBatch: 1 }), 55n)).toEqual({
			ok: true,
			picks: [{ note: 1n, amount: 55n }],
			left: [{ note: 2n, why: "over-batch" }],
			exposed: [],
			undrained: 99n,
		})
	})

	it("refuses zero and below, and says when nothing is bridgeable", () => {
		expect(selectBridgeNotes(input(four), 0n)).toMatchObject({ ok: false, code: "INVALID_AMOUNT", max: 240n })
		expect(selectBridgeNotes(input(four), -1n)).toMatchObject({ ok: false, code: "INVALID_AMOUNT" })
		expect(selectBridgeNotes(input([note(1n, 10n, "revoked")]), 5n)).toMatchObject({ ok: false, code: "NOTHING_BRIDGEABLE", max: 0n })
	})

	it("over seeded random notes, totals, floors and margin draws: picks sum to the total, none past its note, and none takes a whole note while room covers the total", () => {
		let seed = 13n
		const next = (n: bigint) => {
			seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n
			return (seed >> 16n) % n
		}
		const draw = () => Number(next(2n ** 32n)) / 2 ** 32
		let covered = 0
		for (let run = 0; run < 2000; run++) {
			const margin = margins(draw)
			const floor = next(2n) === 0n ? next(2_000_000n) : 0n
			// Values from 1 base unit to 10^12, so every digit count meets the 3-digit cut.
			const notes = Array.from({ length: 1 + Number(next(7n)) }, (_, i) => note(BigInt(i + 1), 1n + next(10n ** (1n + next(12n)))))
			const i = input(notes, { maxBatch: 1 + Number(next(4n)), room: (n) => roomOf(n.value, margin(n.commitment.toString()), floor) })
			const amount = 1n + next(bridgeableMax(i))
			const s = selectBridgeNotes(i, amount)
			if (!s.ok) throw new Error(`run ${run}: ${s.code}`)
			const value = (c: bigint) => (notes.find((n) => n.commitment === c) as PoolNoteView).value
			expect(s.picks.reduce((t, p) => t + p.amount, 0n)).toBe(amount)
			expect(s.picks.every((p) => p.amount > 0n && p.amount <= value(p.note))).toBe(true)
			if (amount <= s.undrained) {
				covered++
				expect(s.exposed).toEqual([])
				expect(s.picks.every((p) => p.amount < value(p.note))).toBe(true)
			} else expect(s.exposed.length).toBeGreaterThan(0)
		}
		// Both branches ran often enough to mean something.
		expect(covered).toBeGreaterThan(500)
		expect(covered).toBeLessThan(1900)
	})

	it("clamps maxBatch to 1..MAX_BATCH", () => {
		const six = [1n, 2n, 3n, 4n, 5n, 6n].map((c) => note(c, 10n))
		expect(bridgeableMax(input(six, { maxBatch: 9 }))).toBe(40n)
		expect(bridgeableMax(input(six, { maxBatch: 0 }))).toBe(10n)
		expect(bridgeableMax(input(six, { maxBatch: Number.NaN }))).toBe(10n)
	})
})
