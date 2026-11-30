/**
 * Which labels pay a send, and in which transactions. Pure: the caller reads each label's state and notes and
 * passes what each can pay now. A label pays from one call at most, so at most its 8 largest notes (`spendCap`),
 * and the labels of one send never repeat across its transactions, so no transaction depends on the wallet having
 * seen an earlier one's nullifiers.
 */
import type { Origin } from "./stack-types"

/** One label's part of a send. */
export interface LabelSend {
	label: bigint
	origin: Origin
	amount: bigint
}

/**
 * A copy of `sends` that one transaction can send as asked, taken before anything is read, so a caller's later
 * change to its array or rows reaches neither the checks nor the payload.
 * @throws RangeError when `sends` holds none or more than `labelsPerTx`, a label twice (two parts would race for
 *   its notes), or an amount outside 1 to 2^128 - 1
 */
export function checkedBatch(sends: readonly LabelSend[], labelsPerTx: number): LabelSend[] {
	const rows = sends.map(({ label, origin, amount }) => ({ label, origin, amount }))
	if (rows.length === 0 || rows.length > labelsPerTx) throw new RangeError(`a batch carries 1 to ${labelsPerTx} label sends`)
	if (new Set(rows.map((s) => s.label)).size !== rows.length) throw new RangeError("a batch pays each label once")
	if (rows.some((s) => s.amount <= 0n || s.amount >= 1n << 128n)) throw new RangeError("a batch sends amounts of 1 to 2^128 - 1")
	return rows
}

/** What a label can pay now (`cap`, `spendCap` of its notes), or why it cannot pay. */
export type LabelFunds<R> = { label: bigint; origin: Origin; cap: bigint } | { label: bigint; origin: Origin; reason: R }

export interface SendLimits {
	/** Label sends one transaction carries: the port's `labelsPerTx`. */
	labelsPerTx: number
	/** Transactions one send may take. */
	maxTxs: number
}

export interface SendPlan<R> {
	/** One entry per transaction, each its label sends in order. */
	txs: LabelSend[][]
	/** The labels that cannot pay now, with why. */
	skipped: { label: bigint; origin: Origin; reason: R }[]
	/** The most a send can pay now within the limits. */
	max: bigint
}

export type PlanRefusal<R> = { refuse: "AMOUNT_INVALID" | "OVER_MAX" } & Omit<SendPlan<R>, "txs">

/** Largest cap first; ties by the smaller label (one entry per label), so equal funds always plan alike. */
const payOrder = (a: { label: bigint; cap: bigint }, b: typeof a): number =>
	a.cap !== b.cap ? (a.cap > b.cap ? -1 : 1) : a.label < b.label ? -1 : 1

function payers<R>(all: readonly LabelFunds<R>[], limits: SendLimits) {
	// A label the wallet lists twice is still one set of notes: the first entry stands.
	const funds = all.filter((f, i) => all.findIndex((g) => g.label === f.label) === i)
	const able = funds.filter((f): f is Extract<LabelFunds<R>, { cap: bigint }> => "cap" in f && f.cap > 0n).sort(payOrder)
	const skipped = funds.filter((f): f is Extract<LabelFunds<R>, { reason: R }> => "reason" in f)
	const usable = able.slice(0, Math.max(0, limits.labelsPerTx * limits.maxTxs))
	return { usable, skipped, max: usable.reduce((sum, f) => sum + f.cap, 0n), capped: usable.length < able.length }
}

/** The most a send can pay now, the labels left out, and whether the limits leave out a label that could pay. */
export function sendMax<R>(funds: readonly LabelFunds<R>[], limits: SendLimits): Omit<SendPlan<R>, "txs"> & { capped: boolean } {
	const { skipped, max, capped } = payers(funds, limits)
	return { skipped, max, capped }
}

/**
 * The fewest labels that pay `amount`, largest first, the last paying the remainder, cut into transactions of
 * `labelsPerTx`. Fewest labels means fewest approvals, and the recipient learns fewest labels.
 * Refuses `AMOUNT_INVALID` for an amount of zero or less, and `OVER_MAX` for one above `max`.
 */
export function planSend<R>(funds: readonly LabelFunds<R>[], amount: bigint, limits: SendLimits): SendPlan<R> | PlanRefusal<R> {
	const { usable, skipped, max } = payers(funds, limits)
	if (amount <= 0n) return { refuse: "AMOUNT_INVALID", skipped, max }
	if (amount > max) return { refuse: "OVER_MAX", skipped, max }
	const sends: LabelSend[] = []
	let left = amount
	for (const f of usable) {
		if (left === 0n) break
		const pay = f.cap < left ? f.cap : left
		sends.push({ label: f.label, origin: f.origin, amount: pay })
		left -= pay
	}
	const txs: LabelSend[][] = []
	for (let i = 0; i < sends.length; i += limits.labelsPerTx) txs.push(sends.slice(i, i + limits.labelsPerTx))
	return { txs, skipped, max }
}
