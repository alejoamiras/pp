import { payEvenShares, roomOf } from "@pp/bridge-core/batch"
import { describe, expect, test } from "vitest"
import { fitsOneTx, inPairs, type PartShape, partShape } from "./chunks"
import { checkedBatch, type LabelFunds, planSend, type SendLimits, sendMax } from "./send-plan"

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

/** Every label's margin 1%, on a grid of 1. */
const EXIT: SendLimits = { maxTxs: 3, rule: "exit", room: (_, value) => roomOf(value, 10_000n, 1n) }

/** What the exit rule holds for one amount. Labels are 1-based indexes into `caps`, one note each. */
function expectExit(funds: readonly LabelFunds<string>[], caps: readonly bigint[], amount: bigint): void {
	const at = `${caps}: ${amount}`
	const plan = planSend(funds, amount, EXIT)
	if (!("txs" in plan)) throw new Error(`${at} refused`)
	expect(planSend([...funds].reverse(), amount, EXIT), at).toEqual(plan)
	const room = (label: bigint) => roomOf(caps[Number(label) - 1] as bigint, 10_000n, 1n)
	const parts = plan.txs.flat()
	expect(
		parts.reduce((sum, p) => sum + p.amount, 0n),
		at,
	).toBe(amount)
	expect(
		parts.every((p) => p.amount <= (caps[Number(p.label) - 1] as bigint)),
		at,
	).toBe(true)
	const over = parts.filter((p) => p.amount > room(p.label))
	if (amount <= plan.undrained) expect(over, at).toEqual([])
	else expect(over.length, at).toBeGreaterThan(0)
	// A part past its room shows alone, or beside another such part, only where its transaction has no part left to pair.
	for (const tx of plan.txs) {
		const exposed = tx.filter((p) => p.amount > room(p.label)).length
		const alone = inPairs(tx).flatMap((call) => (call.every((p) => p.amount > room(p.label)) ? call : []))
		expect(alone.length, at).toBe(Math.max(exposed - (tx.length - exposed), 0))
		expect(plan.exposed.filter((p) => tx.includes(p)).length, at).toBe(alone.length)
	}
}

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

	test("packs whole labels by the nullifier rule, change free: six labels whose 75 leaves change on 8 notes carry 375 in one transaction and 450 in two", () => {
		const six = Array.from({ length: 6 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 10n), 75n))
		expect(sendMax(six, { maxTxs: 1 })).toMatchObject({ max: 375n, capped: true })
		expect(sendMax(six, { maxTxs: 2 })).toMatchObject({ max: 450n, capped: false })
		expect(planSend(six, 376n, { maxTxs: 1 })).toMatchObject({ refuse: "OVER_MAX", max: 375n })
		const whole = planSend(six, 450n, { maxTxs: 2 })
		expect("txs" in whole && whole.txs.map((tx) => tx.length)).toEqual([5, 1])
		// A last part paying less takes no more notes, so it rides with the four whole labels before it.
		const less = planSend(six, 370n, { maxTxs: 1 })
		expect("txs" in less && less.txs.map((tx) => tx.map((p) => p.amount))).toEqual([[75n, 75n, 75n, 75n, 70n]])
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

	test("under the exit rule, four labels to a transaction whatever their notes, so 3 transactions carry 12 labels, each an even share", () => {
		// Thirteen labels of eight notes each: a send's rule would fit five to a transaction.
		const funds = Array.from({ length: 13 }, (_, i) => funded(BigInt(i + 1), notesOf(8, 10n)))
		expect(sendMax(funds, EXIT)).toMatchObject({ max: 960n, capped: true })
		const plan = planSend(funds, 900n, EXIT)
		expect("txs" in plan && plan.txs.map((tx) => tx.length)).toEqual([4, 4, 4])
		// Largest first would pay 80 and 5.
		expect(txsOf(planSend(funds, 85n, EXIT))).toEqual([
			[
				[1n, 42n],
				[2n, 43n],
			],
		])
	})

	test("under the exit rule, a part that pays its label's whole balance never goes as a call alone", () => {
		const funds = [capped(1n, 100_000000n), capped(2n, 80_000000n), capped(3n, 53_419207n)]
		const plan = planSend(funds, 185_000000n, EXIT)
		if (!("txs" in plan)) throw new Error("refused")
		const whole = new Map(funds.map((f) => [f.label, "balance" in f ? f.balance : 0n]))
		const alone = plan.txs.flatMap((tx) => inPairs(tx).flatMap((call) => (call.length === 1 ? call : [])))
		expect(alone.filter((s) => s.amount === whole.get(s.label))).toEqual([])
	})

	test.each([
		["one label short of the amount: 1 unit spare in all", [10n, 9n, 2n], 20n, [9n, 9n, 2n]],
		["the small label pays all it holds, the large one the rest", [40n, 10n], 45n, [35n, 10n]],
		["both hold more than the share: neither is emptied", [10n, 3n], 5n, [3n, 2n]],
		["equal caps and an odd amount: the later label takes the unit", [3n, 3n], 5n, [2n, 3n]],
		["the whole of every label", [4n, 3n, 3n], 10n, [4n, 3n, 3n]],
	])("even shares: %s", (_, caps, amount, want) => {
		expect(payEvenShares(caps, amount)).toEqual(want)
	})

	test("under the exit rule, every amount up to the max sums exactly, stays within each cap, passes a room only past the undrained most, and pairs what it must", () => {
		const sets = [
			[1n, 2n, 3n, 4n, 5n],
			[10n, 9n, 2n],
			[7n, 7n, 7n, 1n],
			[12n, 1n, 1n, 1n, 1n, 1n, 1n],
			[300n, 200n, 150n],
			Array.from({ length: 13 }, (_, i) => BigInt(1 + ((i * 5) % 7))),
		]
		for (const caps of sets) {
			const funds = caps.map((cap, i) => capped(BigInt(i + 1), cap))
			const { max } = sendMax(funds, EXIT)
			for (let amount = 1n; amount <= max; amount++) expectExit(funds, caps, amount)
		}
	})

	test("under the exit rule, a part forced to a label's whole balance rides in a pair with one that leaves change", () => {
		const funds = [capped(1n, 100_000000n), capped(2n, 80_000000n), capped(3n, 50_000000n)]
		const plan = planSend(funds, 228_000000n, EXIT)
		// Rooms 99, 79.2 and 49.5 fall 0.3 short: label 3 goes whole, beside a part that leaves change.
		expect(txsOf(plan)).toEqual([
			[
				[3n, 50_000000n],
				[1n, 98_800000n],
				[2n, 79_200000n],
			],
		])
		expect(plan).toMatchObject({ exposed: [], undrained: 227_700000n })
		// 1.3 short takes two whole labels, and only one part is left to pair with: the other shows alone.
		expect(txsOf(planSend(funds, 229_000000n, EXIT))).toEqual([
			[
				[2n, 80_000000n],
				[1n, 99_000000n],
				[3n, 50_000000n],
			],
		])
		expect(planSend(funds, 229_000000n, EXIT)).toMatchObject({ exposed: [{ label: 3n, amount: 50_000000n }] })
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
