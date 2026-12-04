/**
 * Which labels pay a send, an exit or an unshield, and in which transactions. Pure: the caller reads each label's
 * state and notes and passes what each can pay from now. A label pays from one call at most, so at most its 8
 * largest notes (`spendCap`); a transaction carries the labels its packing rule admits at their worst case (a send's
 * by default); and the labels of one send never repeat across its transactions, so no transaction depends on the
 * wallet having seen an earlier one's nullifiers.
 */
import { splitWithoutDraining } from "@pp/bridge-core/batch"
import { exitFits, fitsOneTx, inPairs, MAX_LABELS_PER_TX, type PartShape, partShape, spendCap } from "./chunks"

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

/**
 * `maxTxs`: transactions one send may take. `rule`: how labels pack into transactions and share the amount; a send's
 * when absent. The exit rule's `room` is the most a part takes from a label that can pay `value` while leaving it
 * change (`roomOf`), the same each time it is asked for one label, so a plan made again splits alike.
 */
export type SendLimits = { maxTxs: number; rule?: "send" } | { maxTxs: number; rule: "exit"; room(label: bigint, value: bigint): bigint }

export type PlanRule = NonNullable<SendLimits["rule"]>

export interface SendPlan<R> {
	/** One entry per transaction, each its label sends in order: under the exit rule, in the calls `inPairs` groups. */
	txs: LabelSend[][]
	/** The labels that cannot pay now, with why. */
	skipped: { label: bigint; reason: R }[]
	/** The most a send can pay now within the limits. */
	max: bigint
	/**
	 * Under the exit rule, the parts past their label's room whose call shows only such parts: a public amount at or
	 * near a label's whole balance, or the sum of such amounts, which can tie it to how the labels were funded.
	 */
	exposed: LabelSend[]
	/** The most this send pays with no part past its label's room: `max` under a send's rule. */
	undrained: bigint
}

export type PlanRefusal<R> = { refuse: "AMOUNT_INVALID" | "OVER_MAX" } & Omit<SendPlan<R>, "txs" | "exposed" | "undrained">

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
 * `able` in pay order, each with the transaction it rides in, packed next-fit until `maxTxs` transactions are full.
 * One part alone fits either rule (a send's at most 3 + 10), so a new transaction never starts over budget. A
 * send's last part may pay less than its label's cap: it takes no more notes than at the cap, and change is free, so
 * it fits where its cap's part was packed. A
 * `maxTxs` that is not a whole number rounds down; `NaN` admits none.
 */
function packed(able: readonly Payer[], { maxTxs, rule = "send" }: SendLimits): { payer: Payer; tx: number }[] {
	const fits = FITS[rule]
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
	const usable = packed(able, limits)
	return { usable, skipped, max: usable.reduce((sum, u) => sum + u.payer.cap, 0n), capped: usable.length < able.length }
}

/** The most a send can pay now, the labels left out, and whether the limits leave out a label that could pay. */
export function sendMax<R>(
	funds: readonly LabelFunds<R>[],
	limits: SendLimits,
): Omit<SendPlan<R>, "txs" | "exposed" | "undrained"> & { capped: boolean } {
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
 * How each rule packs labels into a transaction. An exit's or an unshield's parts go public one call at a time (a pair
 * as its sum), so its packing counts calls, not nullifiers.
 */
const FITS: Record<PlanRule, (parts: readonly PartShape[]) => boolean> = { send: fitsOneTx, exit: exitFits }

type Row = { send: LabelSend; exposed: boolean }

/**
 * A transaction's rows in the order `inPairs` pairs them: each exposed part beside a part that leaves change, while
 * one is left, so its call shows a sum with that part rather than its label's balance alone.
 */
function pairedOrder(rows: readonly Row[]): Row[] {
	const [exposed, kept] = [rows.filter((r) => r.exposed), rows.filter((r) => !r.exposed)]
	const out: Row[] = []
	for (let i = 0; i < Math.max(exposed.length, kept.length); i++) out.push(...[exposed[i], kept[i]].filter((r): r is Row => !!r))
	return out
}

/** The exposed parts whose call carries no part that leaves change. */
const exposedCalls = (txs: readonly Row[][]): LabelSend[] =>
	txs.flatMap((tx) =>
		inPairs(tx.map((r) => ({ ...r, amount: r.send.amount }))).flatMap((call) =>
			call.every((r) => r.exposed) ? call.map((r) => r.send) : [],
		),
	)

/**
 * Who pays what of `amount`, by the rule. A send's: the fewest labels, largest first, each paying all it can until
 * covered, so the recipient learns the fewest labels. An exit's or an unshield's: the fewest labels whose room covers
 * it, sharing it evenly up to their room, so no ticket or credit shows a label's whole balance; only past their room
 * do the fewest labels pay their whole cap (`splitWithoutDraining`).
 */
function split(usable: readonly { payer: Payer }[], amount: bigint, limits: SendLimits) {
	const caps = usable.map((u) => u.payer.cap)
	if (limits.rule !== "exit") return { pays: payLargestFirst(caps, amount), rooms: caps, undrained: caps.reduce((t, c) => t + c, 0n) }
	const sources = usable.map(({ payer }) => ({ value: payer.cap, room: limits.room(payer.label, payer.cap) }))
	const rooms = sources.map((s) => s.room)
	return { pays: splitWithoutDraining(sources, amount), rooms, undrained: rooms.reduce((t, r) => t + r, 0n) }
}

/**
 * The plan for `amount`, in the transactions `sendMax` packed its labels into (`split` says who pays what). Under the
 * exit rule each transaction's rows come in the order `inPairs` groups them, an exposed part beside one that leaves
 * change while one is left. Refuses `AMOUNT_INVALID` for an amount of zero or less, and `OVER_MAX` for one above `max`.
 */
export function planSend<R>(funds: readonly LabelFunds<R>[], amount: bigint, limits: SendLimits): SendPlan<R> | PlanRefusal<R> {
	const { usable, skipped, max } = payers(funds, limits)
	if (amount <= 0n) return { refuse: "AMOUNT_INVALID", skipped, max }
	if (amount > max) return { refuse: "OVER_MAX", skipped, max }
	const { pays, rooms, undrained } = split(usable, amount, limits)
	const rows: Row[][] = []
	usable.forEach(({ payer, tx }, i) => {
		const pay = pays[i] ?? 0n
		if (pay > 0n) rows[tx] = [...(rows[tx] ?? []), { send: { label: payer.label, amount: pay }, exposed: pay > (rooms[i] ?? 0n) }]
	})
	// Under the exit rule a transaction can pay nothing while a later one pays: room, not cap, picks the labels.
	const filled = Array.from(rows, (tx) => tx ?? []).filter((tx) => tx.length > 0)
	const ordered = limits.rule === "exit" ? filled.map(pairedOrder) : filled
	const exposed = limits.rule === "exit" ? exposedCalls(ordered) : []
	return { txs: ordered.map((tx) => tx.map((r) => r.send)), skipped, max, exposed, undrained }
}
