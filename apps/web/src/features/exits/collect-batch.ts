/**
 * Collect all: ready exits of one payee, collected in one Ethereum transaction through Multicall3 from
 * the sender the user reviewed. The port reads each ticket again just before the send and each outcome
 * from the portal after the receipt.
 */
import type { Address, Hash } from "viem"
import type { CollectFailure } from "../../app/context"
import type { LiveStore } from "../../app/live"
import { exitKey } from "../../app/queries"
import type { InFlight } from "../../app/useInFlight"
import type { LeftOut } from "../../app/useLeftOut"
import type { ExitView } from "../../data/ports"
import type { DataSource } from "../../data/source"
import type { SettleOutcome, SettlePlan } from "../../data/stack-types"
import { collectHandoff, failureOf, pendingOf, unconfirmed, unread } from "./collect"
import type { CollectFrom } from "./CollectReview"

/**
 * What the batch did for one ticket. `already`: another payer's transaction paid it; `refused`: it was
 * left out, since it is still proving, the policy refused it, its own settle request cannot be built
 * yet, or the batch's simulation said its collect would fail; `busy`: a collect of it was already going
 * out, so nothing was sent.
 */
export type TicketResult =
	| { kind: "collected"; txHash: Hash }
	| { kind: "already" }
	| { kind: "refused" }
	| { kind: "failed"; failure: CollectFailure }
	| { kind: "busy" }

export const paidOut = (r: TicketResult): boolean => r.kind === "collected" || r.kind === "already"

export interface BatchDeps {
	source: Pick<DataSource, "exits">
	live: LiveStore
	collecting: InFlight<CollectFailure>
	leftOut: LeftOut
	refresh(): void
}

/**
 * A ticket the page may put in a Collect all: ready, not going out, and with no earlier collect that
 * may still pay it, named or not; the per-ticket collect, behind its refresh warning, stays for those.
 */
export function collectable(collecting: InFlight<CollectFailure>, v: ExitView): boolean {
	const f = collecting.failure(exitKey(v))
	return (
		v.status === "ready" &&
		!collecting.has(exitKey(v)) &&
		(f === undefined || (!unconfirmed(f) && !unread(f) && pendingOf(f).length === 0))
	)
}

/**
 * `views` in the order a Collect all takes them, since a batch carries only the first `settleLimit`: the
 * largest amount first, then those left out earlier in this page load, the longest left out first.
 * Ties keep the order given.
 */
export function batchOrder(leftOut: LeftOut, views: readonly ExitView[]): ExitView[] {
	const turn = (v: ExitView) => leftOut.turn(exitKey(v)) ?? -1
	return [...views].sort((a, b) => {
		const by = turn(a) - turn(b)
		if (by !== 0) return by
		return a.ticket.amount === b.ticket.amount ? 0 : a.ticket.amount > b.ticket.amount ? -1 : 1
	})
}

/** The collectable tickets by payee, lower-cased, each list in `batchOrder`. */
export function collectableByPayee(
	collecting: InFlight<CollectFailure>,
	leftOut: LeftOut,
	views: readonly ExitView[],
): Map<Address, ExitView[]> {
	const by = new Map<Address, ExitView[]>()
	for (const v of views) {
		if (!collectable(collecting, v)) continue
		const payee = v.ticket.payee.toLowerCase() as Address
		by.set(payee, [...(by.get(payee) ?? []), v])
	}
	for (const [payee, vs] of by) by.set(payee, batchOrder(leftOut, vs))
	return by
}

type BatchHooks = { handoff(): void; plan(plan: readonly SettlePlan[]): void }

/** The one send a Collect all makes: every ticket's settle in one batch from the reviewed sender. */
export const sendStep = (source: BatchDeps["source"], views: readonly ExitView[], from: CollectFrom, on: BatchHooks) =>
	source.exits.settleBatch(
		views.map((v) => v.ticket),
		{ sender: from.sender, demo: from.demo },
		on,
	)

function resultOf(outcome: SettleOutcome | SettlePlan | undefined): TicketResult {
	if (outcome?.kind === "collected") return { kind: "collected", txHash: outcome.tx }
	if (outcome?.kind === "already") return { kind: "already" }
	if (outcome?.kind === "failed") return { kind: "failed", failure: { code: "REVERTED", txHash: outcome.tx, inBatch: true } }
	if (outcome?.kind === "uncertain") return { kind: "failed", failure: { code: "UNCERTAIN", txHash: outcome.tx } }
	return { kind: "refused" }
}

/**
 * What a row keeps once the dialog closes: only a failure that names a transaction or may still pay
 * the exit; one that sent nothing is the dialog's to say.
 */
const kept = (r: TicketResult): CollectFailure | undefined =>
	r.kind === "failed" && (r.failure.txHash !== undefined || unconfirmed(r.failure)) ? r.failure : undefined

/**
 * Each ticket's result in the order given; `failure` when the batch as a whole failed, which every
 * ticket it was to carry then has, and every ticket when it failed before its plan.
 */
export type BatchEnd = { results: readonly TicketResult[]; failure?: CollectFailure }

const failedAll = (views: readonly ExitView[], plan: readonly SettlePlan[] | undefined, failure: CollectFailure): BatchEnd => ({
	results: views.map((_, i) => {
		const p = plan?.[i]
		return p === undefined || p.kind === "sending" ? { kind: "failed", failure } : resultOf(p)
	}),
	failure,
})

/**
 * Collects `views` in one batch, every ticket held in flight until it ends; `onPlan` hears which of them
 * the transaction carries before the wallet asks. The wallet's handoff refuses the send unless its
 * account, chain and demo choice are still the reviewed ones. Each ticket the batch left out is marked
 * so, and each it paid is no longer.
 */
export async function runCollectAll(
	d: BatchDeps,
	views: readonly ExitView[],
	from: CollectFrom,
	onPlan?: (plan: readonly SettlePlan[]) => void,
): Promise<BatchEnd> {
	if (!views.every((v) => collectable(d.collecting, v))) return { results: views.map(() => ({ kind: "busy" })) }
	const era = d.leftOut.era()
	const guard = collectHandoff(
		d.live,
		from,
		views.map((v) => v.ticket.payee),
	)
	let planned: readonly SettlePlan[] | undefined
	const plan = (p: readonly SettlePlan[]) => {
		planned = p
		onPlan?.(p)
	}
	const batch: Promise<BatchEnd> = sendStep(d.source, views, from, { handoff: guard.handoff, plan }).then(
		(outcomes) => ({ results: views.map((_, i) => resultOf(outcomes[i])) }),
		(err: unknown) => failedAll(views, planned, failureOf(err, guard.refused())),
	)
	// Every key is held before the batch can answer, since each run starts its send in this same turn.
	await Promise.all(views.map((v, i) => d.collecting.run(exitKey(v), async () => kept((await batch).results[i] as TicketResult))))
	const { results } = await batch
	const keysOf = (want: (r: TicketResult) => boolean) => views.filter((_, i) => want(results[i] as TicketResult)).map(exitKey)
	d.leftOut.clear(keysOf(paidOut))
	d.leftOut.mark(
		keysOf((r) => r.kind === "refused"),
		era,
	)
	d.refresh()
	return batch
}
