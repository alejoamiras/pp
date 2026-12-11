import { aspLeaf } from "@pp/bridge-spec"
import type { LabelledLog } from "./check"
import type { Outcome, RequestView, ShieldView } from "./judge"

/** A request whose single payment under this bot's intake stands as of the pin, with the payer and amount the ASP's policy sees. */
export type Admitted = { leaf: bigint; label: bigint; commitment: bigint; payment: LabelledLog & { txHash: string } }

/** A refusal by its transaction hash and reason only; the reader logs it once the tick's end check passes. */
export type Refused = { event: "birth_refused" | "payment_refused"; txHash: string; reason: string }

/**
 * One token's result. `pending` counts judgments still missing, `unresolved` the ones built on answers that
 * disagree, and `contested` the unresolved ones in a conflict group, where hiding a member can admit a label.
 */
export type Tally = { leaves: bigint[]; refused: Refused[]; pending: number; unresolved: number; contested: number; error?: unknown }

function tally(keys: bigint[]): Map<bigint, number> {
	const n = new Map<bigint, number>()
	for (const k of keys) n.set(k, (n.get(k) ?? 0) + 1)
	return n
}

type Counter = { pending: number; unresolved: number; contested: number; error?: unknown }

function count(c: Counter, o: Outcome<unknown>, inGroup: boolean): void {
	if ("pending" in o) {
		c.pending++
		c.error ??= o.pending
	} else if (o.unresolved) {
		c.unresolved++
		if (inGroup) c.contested++
	}
}

/**
 * The rules' conflict groups: a commitment with more than one candidate payment, and an `E.x`, so a label, that
 * candidates of more than one commitment name. `double_paid` and `duplicate` refuse a whole group once every member
 * stands. The query's `E.x`s are unverified, which can only widen a group.
 */
function grouped(views: RequestView[]): (v: RequestView) => boolean {
	const ephs = tally(views.flatMap((v) => v.ephXs))
	return (v) => v.payments.length > 1 || v.ephXs.some((x) => (ephs.get(x) ?? 0) > 1)
}

function counts(shields: ShieldView[], requests: RequestView[]): Counter {
	const c: Counter = { pending: 0, unresolved: 0, contested: 0 }
	for (const s of shields) count(c, s.outcome, false)
	const inGroup = grouped(requests)
	for (const v of requests) for (const p of v.payments) count(c, p.outcome, inGroup(v))
	return c
}

/** The one standing payment of `v` under this bot's intake, or null: none stands, one is still pending, or two do. */
function settle(v: RequestView, refused: Refused[]): Admitted | null {
	const paid: Admitted["payment"][] = []
	let waiting = false
	for (const { txHash, outcome } of v.payments) {
		if ("pending" in outcome) waiting = true
		else if (outcome.verdict.ok) paid.push(...outcome.verdict.logs.map((log) => ({ ...log, txHash })))
		// A payment above the pin may yet stand, as of a later pin.
		else if (outcome.verdict.reason !== "above_pin") refused.push({ event: "payment_refused", txHash, reason: outcome.verdict.reason })
	}
	if (waiting) return null
	if (paid.length > 1) {
		for (const p of paid) refused.push({ event: "payment_refused", txHash: p.txHash, reason: "double_paid" })
		return null
	}
	const [payment] = paid
	return payment ? { leaf: aspLeaf(payment.label), label: payment.label, commitment: v.commitment, payment } : null
}

/** Refuses every label that more than one standing request derives. */
function once(valid: Admitted[], refused: Refused[]): Admitted[] {
	const labels = tally(valid.map((v) => v.label))
	return valid.filter((v) => {
		const single = labels.get(v.label) === 1
		if (!single) refused.push({ event: "payment_refused", txHash: v.payment.txHash, reason: "duplicate" })
		return single
	})
}

/** Applies the decision rules to one token's judged events; pure, so a tick equals a full scan of the same views. */
export function combine(shields: ShieldView[], requests: RequestView[]): Tally {
	const refused: Refused[] = []
	const leaves = new Set<bigint>()
	for (const s of shields) {
		if ("pending" in s.outcome) continue
		if (s.outcome.verdict.ok) leaves.add(s.outcome.verdict.leaf)
		else refused.push({ event: "birth_refused", txHash: s.txHash, reason: s.outcome.verdict.reason })
	}
	const standing: Admitted[] = []
	for (const v of requests) {
		const admitted = settle(v, refused)
		if (admitted) standing.push(admitted)
	}
	for (const a of once(standing, refused)) leaves.add(a.leaf)
	return { leaves: [...leaves], refused, ...counts(shields, requests) }
}
