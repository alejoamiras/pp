/**
 * Which labels pay a send, and in which transactions. Pure: the caller reads each label's state and notes and
 * passes what each can pay from now. A label pays from one call at most, so at most its 8 largest notes
 * (`spendCap`); a transaction carries the labels the nullifier rule admits at its worst case (`fitsOneTx`); and the
 * labels of one send never repeat across its transactions, so no transaction depends on the wallet having seen an
 * earlier one's nullifiers.
 */
import {
	ACCOUNT_INIT_NULLIFIERS,
	MAX_LABELS_PER_TX,
	type PartShape,
	partShape,
	spendCap,
	TX_NULLIFIER_BUDGET,
	txNullifiers,
	worstHandshakes,
} from "./chunks"

/** One label's part of a send. */
export interface LabelSend {
	label: bigint
	amount: bigint
}

/**
 * A copy of `sends` that one transaction can send as asked, taken before anything is read, so a caller's later
 * change to its array or rows reaches neither the checks nor the payload.
 * @throws RangeError when `sends` holds none or more than `MAX_LABELS_PER_TX`, a label twice (two parts would race
 *   for its notes), or an amount outside 1 to 2^128 - 1
 */
export function checkedBatch(sends: readonly LabelSend[]): LabelSend[] {
	const rows = sends.map(({ label, amount }) => ({ label, amount }))
	if (rows.length === 0 || rows.length > MAX_LABELS_PER_TX) throw new RangeError(`a batch carries 1 to ${MAX_LABELS_PER_TX} label sends`)
	if (new Set(rows.map((s) => s.label)).size !== rows.length) throw new RangeError("a batch pays each label once")
	if (rows.some((s) => s.amount <= 0n || s.amount >= 1n << 128n)) throw new RangeError("a batch sends amounts of 1 to 2^128 - 1")
	return rows
}

/**
 * What a label can pay from now: its note values as read, and its balance, which bounds what it pays when the notes
 * read runs ahead of it. Or why it cannot pay.
 */
export type LabelFunds<R> = { label: bigint; notes: readonly bigint[]; balance: bigint } | { label: bigint; reason: R }

export interface SendLimits {
	/** Transactions one send may take. */
	maxTxs: number
}

export interface SendPlan<R> {
	/** One entry per transaction, each its label sends in order. */
	txs: LabelSend[][]
	/** The labels that cannot pay now, with why. */
	skipped: { label: bigint; reason: R }[]
	/** The most a send can pay now within the limits. */
	max: bigint
}

export type PlanRefusal<R> = { refuse: "AMOUNT_INVALID" | "OVER_MAX" } & Omit<SendPlan<R>, "txs">

interface Payer {
	label: bigint
	cap: bigint
	/** The part paying `cap` spends. */
	full: PartShape
}

/** Largest cap first; ties by the smaller label (one entry per label), so equal funds always plan alike. */
const payOrder = (a: Payer, b: Payer): number => (a.cap !== b.cap ? (a.cap > b.cap ? -1 : 1) : a.label < b.label ? -1 : 1)

function payerOf<R>(f: LabelFunds<R>): Payer | null {
	if ("reason" in f) return null
	const most = spendCap(f.notes)
	const cap = most < f.balance ? most : f.balance
	const full = partShape(f.notes, cap)
	return full === null ? null : { label: f.label, cap, full }
}

/**
 * Only a send's last part pays less than its label's cap, so only it can return change it would not at its cap.
 * Each transaction keeps room for that: the change note's nullifier and its handshake's. Its notes are no more
 * than at the cap.
 */
const CHANGE_RESERVE = 2

const fits = (parts: readonly PartShape[]): boolean =>
	parts.length <= MAX_LABELS_PER_TX &&
	txNullifiers(parts, worstHandshakes(parts), ACCOUNT_INIT_NULLIFIERS) + CHANGE_RESERVE <= TX_NULLIFIER_BUDGET

/**
 * `able` in pay order, each with the transaction it rides in, packed next-fit until `maxTxs` transactions are full.
 * One part alone always fits (at most 3 + 12 + 2), so a new transaction never starts over budget. A `maxTxs` that is
 * not a whole number rounds down; `NaN` admits none.
 */
function packed(able: readonly Payer[], maxTxs: number): { payer: Payer; tx: number }[] {
	const limit = Math.floor(maxTxs)
	const out: { payer: Payer; tx: number }[] = []
	let tx = 0
	let parts: PartShape[] = []
	for (const payer of able) {
		parts = [...parts, payer.full]
		if (!fits(parts)) {
			tx++
			parts = [payer.full]
		}
		if (!(tx < limit)) break
		out.push({ payer, tx })
	}
	return out
}

function payers<R>(all: readonly LabelFunds<R>[], limits: SendLimits) {
	// A label the wallet lists twice is still one set of notes: the first entry stands.
	const funds = all.filter((f, i) => all.findIndex((g) => g.label === f.label) === i)
	const able = funds.flatMap((f) => payerOf(f) ?? []).sort(payOrder)
	const skipped = funds.filter((f): f is Extract<LabelFunds<R>, { reason: R }> => "reason" in f)
	const usable = packed(able, limits.maxTxs)
	return { usable, skipped, max: usable.reduce((sum, u) => sum + u.payer.cap, 0n), capped: usable.length < able.length }
}

/** The most a send can pay now, the labels left out, and whether the limits leave out a label that could pay. */
export function sendMax<R>(funds: readonly LabelFunds<R>[], limits: SendLimits): Omit<SendPlan<R>, "txs"> & { capped: boolean } {
	const { skipped, max, capped } = payers(funds, limits)
	return { skipped, max, capped }
}

/**
 * The fewest labels that pay `amount`, largest first, the last paying the remainder, in the transactions `sendMax`
 * packed them into, so the recipient learns the fewest labels.
 * Refuses `AMOUNT_INVALID` for an amount of zero or less, and `OVER_MAX` for one above `max`.
 */
export function planSend<R>(funds: readonly LabelFunds<R>[], amount: bigint, limits: SendLimits): SendPlan<R> | PlanRefusal<R> {
	const { usable, skipped, max } = payers(funds, limits)
	if (amount <= 0n) return { refuse: "AMOUNT_INVALID", skipped, max }
	if (amount > max) return { refuse: "OVER_MAX", skipped, max }
	const txs: LabelSend[][] = []
	let left = amount
	for (const { payer, tx } of usable) {
		if (left === 0n) break
		const pay = payer.cap < left ? payer.cap : left
		txs[tx] = [...(txs[tx] ?? []), { label: payer.label, amount: pay }]
		left -= pay
	}
	return { txs, skipped, max }
}
