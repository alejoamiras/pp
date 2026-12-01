import { describe, expect, test } from "vitest"
import { fitsOneTx, type PartShape, partShape } from "./chunks"
import { checkedBatch, type LabelFunds, planSend, sendMax } from "./send-plan"

const LIMITS = { maxTxs: 3 }
const funded = (label: bigint, notes: bigint[], balance = notes.reduce((a, b) => a + b, 0n)): LabelFunds<string> => ({
	label,
	notes,
	balance,
})
/** One note of `cap`. */
const capped = (label: bigint, cap: bigint) => funded(label, [cap])
const closed = (label: bigint, reason: string): LabelFunds<string> => ({ label, reason })
const notesOf = (count: number, value: bigint) => Array.from({ length: count }, () => value)

const txsOf = (p: ReturnType<typeof planSend<string>>) => ("txs" in p ? p.txs.map((tx) => tx.map((s) => [s.label, s.amount])) : p.refuse)

describe("a send's plan", () => {
	test.each([
		["one label covers it", [capped(1n, 50n), capped(2n, 80n)], 60n, [[[2n, 60n]]]],
		[
			"largest first, the last paying the remainder",
			[capped(1n, 10n), capped(2n, 30n), capped(3n, 20n)],
			45n,
			[
				[
					[2n, 30n],
					[3n, 15n],
				],
			],
		],
		[
			"equal caps: the smaller label first",
			[capped(9n, 20n), capped(1n, 20n), capped(4n, 20n)],
			50n,
			[
				[
					[1n, 20n],
					[4n, 20n],
					[9n, 10n],
				],
			],
		],
		[
			"exactly the max takes every usable label",
			[capped(1n, 10n), capped(2n, 5n)],
			15n,
			[
				[
					[1n, 10n],
					[2n, 5n],
				],
			],
		],
		[
			"a label listed twice pays once, at its first entry",
			[capped(1n, 10n), capped(1n, 30n), capped(2n, 5n)],
			15n,
			[
				[
					[1n, 10n],
					[2n, 5n],
				],
			],
		],
	] as const)("%s", (_, funds, amount, want) => {
		expect(txsOf(planSend(funds, amount, LIMITS))).toEqual(want)
	})

	test("a balance below what the notes pay bounds the label, which then returns change", () => {
		expect(txsOf(planSend([funded(1n, [40n, 30n], 50n)], 50n, LIMITS))).toEqual([[[1n, 50n]]])
		expect(sendMax([funded(1n, [40n, 30n], 50n)], LIMITS).max).toBe(50n)
		// A balance of zero pays nothing, though the notes read lists some.
		expect(sendMax([funded(1n, [10n], 0n)], LIMITS)).toMatchObject({ max: 0n, capped: false, skipped: [] })
	})

	test("packs whole labels by the nullifier rule: six of eight 10-unit notes carry 400 in one transaction and 480 in two", () => {
		const six = Array.from({ length: 6 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 10n)))
		expect(sendMax(six, { maxTxs: 1 })).toMatchObject({ max: 400n, capped: true })
		expect(sendMax(six, { maxTxs: 2 })).toMatchObject({ max: 480n, capped: false })
		expect(planSend(six, 401n, { maxTxs: 1 })).toMatchObject({ refuse: "OVER_MAX", max: 400n })
		const whole = planSend(six, 480n, { maxTxs: 2 })
		expect("txs" in whole && whole.txs.map((tx) => tx.length)).toEqual([5, 1])
	})

	test("the max counts only what maxTxs transactions carry, and capped says a label that could pay was left out", () => {
		// One-note labels: 8 to a transaction, the call's label bound.
		const thirteen = Array.from({ length: 13 }, (_, i) => capped(BigInt(i + 1), 10n + BigInt(i)))
		// The 8 largest caps are 15..22.
		expect(sendMax(thirteen, { maxTxs: 1 })).toMatchObject({ max: 148n, capped: true })
		expect(planSend(thirteen, 149n, { maxTxs: 1 })).toMatchObject({ refuse: "OVER_MAX", max: 148n })
		expect(sendMax(thirteen, { maxTxs: 2 })).toMatchObject({ max: 208n, capped: false })
		const full = planSend(thirteen, 208n, { maxTxs: 2 })
		expect("txs" in full && full.txs.map((tx) => tx.length)).toEqual([8, 5])
		// A duplicate counts once, at its first entry, even when that entry cannot pay.
		expect(sendMax([closed(1n, "not on the list yet"), ...thirteen], { maxTxs: 2 })).toMatchObject({ max: 198n, capped: false })
	})

	test("no transaction carries no label, nor does a limit that is not a number", () => {
		for (const maxTxs of [0, -1, 0.5, Number.NaN])
			expect(sendMax([capped(1n, 10n)], { maxTxs })).toMatchObject({ max: 0n, capped: true })
		expect(sendMax([capped(1n, 10n), capped(2n, 10n)], { maxTxs: 1.5 }).max).toBe(20n)
		expect(sendMax([closed(1n, "not on the list yet")], { maxTxs: 0 })).toMatchObject({ max: 0n, capped: false })
		expect(planSend([capped(1n, 10n)], 1n, { maxTxs: 0 })).toMatchObject({ refuse: "OVER_MAX", max: 0n })
	})

	test.each([
		["six labels of eight notes", Array.from({ length: 6 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 2n))), 2],
		[
			"mixed note counts and values, one bounded by its balance",
			[
				funded(1n, [3n, 2n, 2n, 1n]),
				funded(2n, notesOf(8, 2n)),
				funded(3n, [5n, 4n], 6n),
				funded(4n, notesOf(7, 3n)),
				funded(5n, [9n, 1n, 1n]),
				funded(6n, notesOf(8, 1n)),
				funded(7n, notesOf(6, 2n)),
				funded(8n, [4n, 4n, 4n]),
			],
			2,
		],
		["twenty one-note labels", Array.from({ length: 20 }, (_, i) => capped(BigInt(i + 1), BigInt(1 + (i % 3)))), 3],
	] as const)("%s: every amount up to the max plans within maxTxs, each transaction inside the rule", (_, funds, maxTxs) => {
		const notes = new Map(funds.map((f) => [f.label, "notes" in f ? f.notes : []]))
		const { max } = sendMax(funds, { maxTxs })
		for (let amount = 1n; amount <= max; amount++) {
			const plan = planSend(funds, amount, { maxTxs })
			if (!("txs" in plan)) throw new Error(`${amount} refused`)
			expect(plan.txs.length).toBeLessThanOrEqual(maxTxs)
			const sends = plan.txs.flat()
			expect(sends.reduce((sum, s) => sum + s.amount, 0n)).toBe(amount)
			expect(new Set(sends.map((s) => s.label)).size).toBe(sends.length)
			for (const tx of plan.txs) {
				const shapes = tx.map((s) => partShape(notes.get(s.label) ?? [], s.amount) as PartShape)
				expect(fitsOneTx(shapes), `${amount}: ${JSON.stringify(shapes)}`).toBe(true)
			}
		}
		expect(planSend(funds, max + 1n, { maxTxs })).toMatchObject({ refuse: "OVER_MAX" })
	})

	test("a label that cannot pay is listed with its reason and never planned", () => {
		const funds = [capped(1n, 40n), closed(2n, "not on the list yet"), capped(3n, 0n)]
		const plan = planSend(funds, 40n, LIMITS)
		expect(txsOf(plan)).toEqual([[[1n, 40n]]])
		expect(plan.skipped).toEqual([{ label: 2n, reason: "not on the list yet" }])
		expect(plan.max).toBe(40n)
	})

	test("refuses an amount of zero or less, and one above the max, saying the max", () => {
		const funds = [capped(1n, 40n)]
		expect(planSend(funds, 0n, LIMITS)).toMatchObject({ refuse: "AMOUNT_INVALID", max: 40n })
		expect(planSend(funds, -1n, LIMITS)).toMatchObject({ refuse: "AMOUNT_INVALID" })
		expect(planSend(funds, 41n, LIMITS)).toMatchObject({ refuse: "OVER_MAX", max: 40n })
		expect(planSend([], 1n, LIMITS)).toMatchObject({ refuse: "OVER_MAX", max: 0n })
	})
})

describe("a batch the port takes", () => {
	const row = (label: bigint, amount = 1n) => ({ label, amount })

	test("is a copy of the rows, cut to what each declares, so a later change reaches nothing", () => {
		const given = [{ ...row(1n), to: "elsewhere" }]
		const rows = checkedBatch(given)
		given[0] = { ...row(9n), to: "elsewhere" }
		expect(rows).toEqual([row(1n)])
	})

	test("refuses no rows, more than eight, a label twice, and amounts outside 1 to 2^128 - 1", () => {
		const max = (1n << 128n) - 1n
		const eight = Array.from({ length: 8 }, (_, i) => row(BigInt(i + 1)))
		expect(checkedBatch([row(1n, max)])).toEqual([row(1n, max)])
		expect(checkedBatch(eight)).toEqual(eight)
		for (const rows of [[], [...eight, row(9n)], [row(1n), row(1n)], [row(1n, 0n)], [row(1n, -1n)], [row(1n, max + 1n)]])
			expect(() => checkedBatch(rows)).toThrow(RangeError)
	})
})
