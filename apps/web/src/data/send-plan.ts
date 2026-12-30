/**
 * Which labels pay a send, an exit or an unshield, and in which transactions. Pure: the caller reads each label's
 * state and notes and passes what each can pay from now. A label pays from one call at most, so at most its 8
 * largest notes (`spendCap`); a transaction carries the labels its packing rule admits at their worst case (a send's
 * by default); and the labels of one send never repeat across its transactions, so no transaction depends on the
 * wallet having seen an earlier one's nullifiers.
 */
import { exitFits, fitsOneTx, MAX_LABELS_PER_TX, type PartShape, partShape, spendCap } from "./chunks"

/** One label's part of a send. */
export interface LabelSend {
	label: bigint
	amount: bigint
}

/**
 * A copy of `sends` that one transaction can send as asked, taken before anything is read, so a caller's later
 * change to its array or rows reaches neither the checks nor the payload.
 * @throws RangeError when `sends` holds none or more than `max`, a label twice (two parts would race for its
 *   notes), or an amount outside 1 to 2^128 - 1
 */
export function checkedBatch(sends: readonly LabelSend[], max = MAX_LABELS_PER_TX): LabelSend[] {
	const rows = sends.map(({ label, amount }) => ({ label, amount }))
	if (rows.length === 0 || rows.length > max) throw new RangeError(`a batch carries 1 to ${max} label sends`)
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
	/** How labels pack into transactions and share the amount (`RULES`); a send's when absent. */
	rule?: PlanRule
}

/**
 * `sealed`: a send whose wallet builds and seals each transaction, `transfer_private` from one label or
 * `transfer_private_labels` from several, up to `MAX_SEALED_LABELS`. `sealedExit`: an exit sealed the same way,
 * `exit_private` from one label or `exit_private_pair` from two.
 */
export type PlanRule = "send" | "sealed" | "exit" | "sealedExit"

/**
 * Labels one sealed transaction pays from: at most the wallet intent's `MAX_SEND_LABELS`, which a test pins, since the
 * page bundle must not load the wallet schema's Aztec imports. A slower proof needs only a lower value here.
 */
export const MAX_SEALED_LABELS = 8

/** Labels one sealed exit burns: the wallet intent's `MAX_EXIT_LABELS`, which a test pins, as `MAX_SEALED_LABELS`. */
export const MAX_SEALED_EXIT_LABELS = 2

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

/** A part as the packing sees it: its label's part at the cap, so what any share of the plan pays stays within it. */
type CappedPart = PartShape & { amount: bigint }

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
 * `able` in pay order, each with the transaction it rides in, packed next-fit until `maxTxs` transactions are full.
 * One part alone fits every rule (a send's at most 3 + 10; a cap is below 2^128), so a new transaction never starts
 * over budget. A
 * send's last part may pay less than its label's cap: it takes no more notes than at the cap, and change is free, so
 * it fits where its cap's part was packed. A
 * `maxTxs` that is not a whole number rounds down; `NaN` admits none.
 */
function packed(able: readonly Payer[], { maxTxs, rule = "send" }: SendLimits): { payer: Payer; tx: number }[] {
	const { fits } = RULES[rule]
	const limit = Math.floor(maxTxs)
	const out: { payer: Payer; tx: number }[] = []
	let tx = 0
	let parts: CappedPart[] = []
	for (const payer of able) {
		const part = { ...payer.full, amount: payer.cap }
		parts = [...parts, part]
		if (!fits(parts)) {
			tx++
			parts = [part]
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
	const usable = packed(able, limits)
	return { usable, skipped, max: usable.reduce((sum, u) => sum + u.payer.cap, 0n), capped: usable.length < able.length }
}

/** The most a send can pay now, the labels left out, and whether the limits leave out a label that could pay. */
export function sendMax<R>(funds: readonly LabelFunds<R>[], limits: SendLimits): Omit<SendPlan<R>, "txs"> & { capped: boolean } {
	const { skipped, max, capped } = payers(funds, limits)
	return { skipped, max, capped }
}

/**
 * What each label pays of `amount`, from their caps in pay order: each pays all it can until `amount` is covered, so
 * the fewest labels pay and only the last of them pays less than its cap; the rest pay nothing. `amount` is at most
 * the caps' sum.
 */
export function payLargestFirst(caps: readonly bigint[], amount: bigint): bigint[] {
	let left = amount
	return caps.map((cap) => {
		const pay = cap < left ? cap : left
		left -= pay
		return pay
	})
}

/**
 * What each label pays of `amount` in even shares, up to its cap: a label pays all it holds only when the share,
 * lifted by the smaller labels' shortfall, reaches its cap; the rest pay the share rounded down, and the base units
 * left over go one each to the largest caps (the later on a tie), so no part exceeds its cap and none is below the
 * smaller of the least cap and `amount / caps.length`, rounded down. `amount` is at most the caps' sum.
 */
export function payEvenShares(caps: readonly bigint[], amount: bigint): bigint[] {
	const order = caps.map((cap, i) => ({ cap, i })).sort((a, b) => (a.cap !== b.cap ? (a.cap < b.cap ? -1 : 1) : a.i - b.i))
	const pays = caps.map(() => 0n)
	let left = amount
	let k = 0
	for (; k < order.length; k++) {
		const { cap, i } = order[k] as { cap: bigint; i: number }
		if (cap * BigInt(order.length - k) > left) break
		pays[i] = cap
		left -= cap
	}
	const rest = order.slice(k).reverse()
	const n = BigInt(rest.length)
	rest.forEach(({ i }, j) => {
		pays[i] = left / n + (BigInt(j) < left % n ? 1n : 0n)
	})
	return pays
}

/**
 * Each rule's packing and split. One-amount exits and unshields share evenly because a ticket or credit that equals
 * a label's whole balance can be matched to the bridge that funded it, and a tiny last ticket costs more to collect
 * than it pays. A sealed exit's pair sums its parts as a u128 before any write, so two labels whose caps reach 2^128
 * go as two transactions: past it the wallet would refuse the intent.
 */
const RULES: Record<PlanRule, { fits(parts: readonly CappedPart[]): boolean; split(caps: readonly bigint[], amount: bigint): bigint[] }> = {
	send: { fits: fitsOneTx, split: payLargestFirst },
	sealed: { fits: (parts) => parts.length <= MAX_SEALED_LABELS && fitsOneTx(parts), split: payLargestFirst },
	exit: { fits: exitFits, split: payEvenShares },
	sealedExit: {
		fits: (parts) => parts.length <= MAX_SEALED_EXIT_LABELS && parts.reduce((sum, p) => sum + p.amount, 0n) < 1n << 128n,
		split: payEvenShares,
	},
}

/**
 * The fewest labels that pay `amount`, largest first, in the transactions `sendMax` packed them into, so the
 * recipient learns the fewest labels; the rule's split shares the amount among them (a send's: the last pays the rest).
 * Refuses `AMOUNT_INVALID` for an amount of zero or less, and `OVER_MAX` for one above `max`.
 */
export function planSend<R>(funds: readonly LabelFunds<R>[], amount: bigint, limits: SendLimits): SendPlan<R> | PlanRefusal<R> {
	const { usable, skipped, max } = payers(funds, limits)
	if (amount <= 0n) return { refuse: "AMOUNT_INVALID", skipped, max }
	if (amount > max) return { refuse: "OVER_MAX", skipped, max }
	const caps = usable.map((u) => u.payer.cap)
	// The labels largest first takes are a prefix of pay order; a split only shares the amount among them.
	const used = payLargestFirst(caps, amount).filter((pay) => pay > 0n).length
	const pays = RULES[limits.rule ?? "send"].split(caps.slice(0, used), amount)
	const txs: LabelSend[][] = []
	usable.forEach(({ payer, tx }, i) => {
		const pay = pays[i] ?? 0n
		if (pay > 0n) txs[tx] = [...(txs[tx] ?? []), { label: payer.label, amount: pay }]
	})
	return { txs, skipped, max }
}
