import { aspLeaf } from "@pp/bridge-spec"
import type { PaidLog } from "./check"
import type { Outcome, PaymentView, RequestView, ShieldView } from "./judge"

/** A request whose opening and single payment stand as of the pin, with the payer and amount the ASP's policy sees. */
export type Admitted = { leaf: bigint; label: bigint; commitment: bigint; opening: string; payment: PaidLog & { txHash: string } }

/** A refusal by its transaction hash and reason only; the reader logs it once the tick's end check passes. */
export type Refused = { event: "birth_refused" | "request_refused" | "payment_refused"; txHash: string; reason: string }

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

function count(c: Counter, o: Outcome<unknown> | undefined, inGroup: boolean): void {
	if (!o) return
	if ("pending" in o) {
		c.pending++
		c.error ??= o.pending
	} else if (o.unresolved) {
		c.unresolved++
		if (inGroup) c.contested++
	}
}

/**
 * The rules' conflict groups: a label or a commitment more than one valid opening names, and a commitment with
 * more than one candidate payment. `once` and `double_paid` refuse a whole group once every member stands.
 */
function grouped(views: RequestView[]): (v: RequestView) => boolean {
	const valid = views.filter((v) => v.valid)
	const labels = tally(valid.map((v) => v.found.event.label))
	const commitments = tally(valid.map((v) => v.found.event.commitment))
	return (v) =>
		v.valid && ((labels.get(v.found.event.label) ?? 0) > 1 || (commitments.get(v.found.event.commitment) ?? 0) > 1 || v.candidates > 1)
}

function counts(shields: ShieldView[], requests: RequestView[]): Counter {
	const c: Counter = { pending: 0, unresolved: 0, contested: 0 }
	for (const s of shields) count(c, s.outcome, false)
	const inGroup = grouped(requests)
	const payments = new Map<string, { outcome: PaymentView["outcome"]; inGroup: boolean }>()
	for (const v of requests) {
		count(c, v.opening, inGroup(v))
		for (const p of v.payments) {
			const key = `${v.found.event.commitment}:${p.txHash.toLowerCase()}`
			const seen = payments.get(key)
			payments.set(key, { outcome: p.outcome, inGroup: (seen?.inGroup ?? false) || inGroup(v) })
		}
	}
	for (const p of payments.values()) count(c, p.outcome, p.inGroup)
	return c
}

/** The opening `v` and its one payment, or null: refused, or not judged yet, or no payment stands. */
function settle(v: RequestView, refused: Refused[]): Admitted | null {
	const opening = v.found.txHash
	if (!v.valid) refused.push({ event: "request_refused", txHash: opening, reason: "invalid_fields" })
	if (!v.opening || "pending" in v.opening) return null
	if (v.opening.verdict) {
		refused.push({ event: "request_refused", txHash: opening, reason: v.opening.verdict })
		return null
	}
	const paid: Admitted["payment"][] = []
	let waiting = false
	for (const { txHash, outcome } of v.payments) {
		if ("pending" in outcome) waiting = true
		else if (outcome.verdict.ok) paid.push(...outcome.verdict.logs.map((log) => ({ ...log, txHash })))
		// A payment above the pin may yet stand, as of a later pin.
		else if (outcome.verdict.reason !== "above_pin") refused.push({ event: "payment_refused", txHash, reason: outcome.verdict.reason })
	}
	if (waiting) return null
	if (paid.length > 1) refused.push({ event: "request_refused", txHash: opening, reason: "double_paid" })
	const [payment] = paid
	if (paid.length !== 1 || !payment) return null
	const { label, commitment } = v.found.event
	return { leaf: aspLeaf(label), label, commitment, opening, payment }
}

/** Refuses every label and every commitment that more than one standing request names. */
function once(valid: Admitted[], refused: Refused[]): Admitted[] {
	const labels = tally(valid.map((v) => v.label))
	const commitments = tally(valid.map((v) => v.commitment))
	return valid.filter((v) => {
		const single = labels.get(v.label) === 1 && commitments.get(v.commitment) === 1
		if (!single) refused.push({ event: "request_refused", txHash: v.opening, reason: "duplicate" })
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
