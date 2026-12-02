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
import type { ExitView } from "../../data/ports"
import type { DataSource } from "../../data/source"
import type { SettleOutcome } from "../../data/stack-types"
import { collectHandoff, failureOf, pendingOf, unconfirmed } from "./collect"
import type { CollectFrom } from "./CollectReview"

/**
 * What the batch did for one ticket. `already`: another payer's transaction paid it; `refused`: the
 * batch's simulation said its collect would fail, so it was left out; `busy`: a collect of it was
 * already going out, so nothing was sent.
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
	refresh(): void
}

/** A ticket the page may put in a Collect all: ready, not going out, and with no earlier collect that may still pay it. */
export const collectable = (collecting: InFlight<CollectFailure>, v: ExitView): boolean =>
	v.status === "ready" && !collecting.has(exitKey(v)) && pendingOf(collecting.failure(exitKey(v))).length === 0

/** The collectable tickets by payee, lower-cased, each list in the order given. */
export function collectableByPayee(collecting: InFlight<CollectFailure>, views: readonly ExitView[]): Map<Address, ExitView[]> {
	const by = new Map<Address, ExitView[]>()
	for (const v of views) {
		if (!collectable(collecting, v)) continue
		const payee = v.ticket.payee.toLowerCase() as Address
		by.set(payee, [...(by.get(payee) ?? []), v])
	}
	return by
}

/** The one send a Collect all makes: every ticket's settle in one batch from the reviewed sender. */
export const sendStep = (source: BatchDeps["source"], views: readonly ExitView[], from: CollectFrom, on: { handoff(): void }) =>
	source.exits.settleBatch(
		views.map((v) => v.ticket),
		{ sender: from.sender, demo: from.demo },
		on,
	)

function resultOf(outcome: SettleOutcome | undefined): TicketResult {
	if (outcome?.kind === "collected") return { kind: "collected", txHash: outcome.tx }
	if (outcome?.kind === "already") return { kind: "already" }
	if (outcome?.kind === "failed") return { kind: "failed", failure: { code: "REVERTED", txHash: outcome.tx } }
	return { kind: "refused" }
}

/**
 * What a row keeps once the dialog closes: only a failure that names a transaction or may still pay
 * the exit; one that sent nothing is the dialog's to say.
 */
const kept = (r: TicketResult): CollectFailure | undefined =>
	r.kind === "failed" && (r.failure.txHash !== undefined || unconfirmed(r.failure)) ? r.failure : undefined

/** Each ticket's result in the order sent; `failure` when the batch as a whole failed, which every result then carries. */
export type BatchEnd = { results: readonly TicketResult[]; failure?: CollectFailure }

const failedAll = (views: readonly ExitView[], failure: CollectFailure): BatchEnd => ({
	results: views.map(() => ({ kind: "failed", failure })),
	failure,
})

/**
 * Collects `views` in one batch, every ticket held in flight until it ends. The wallet's handoff refuses
 * the send unless its account, chain and demo choice are still the reviewed ones.
 */
export async function runCollectAll(d: BatchDeps, views: readonly ExitView[], from: CollectFrom): Promise<BatchEnd> {
	if (!views.every((v) => collectable(d.collecting, v))) return { results: views.map(() => ({ kind: "busy" })) }
	const on = collectHandoff(d.live, from)
	const batch: Promise<BatchEnd> = sendStep(d.source, views, from, on).then(
		(outcomes) => ({ results: views.map((_, i) => resultOf(outcomes[i])) }),
		(err: unknown) => failedAll(views, failureOf(err, on.refused())),
	)
	// Every key is held before the batch can answer, since each run starts its send in this same turn.
	await Promise.all(views.map((v, i) => d.collecting.run(exitKey(v), async () => kept((await batch).results[i] as TicketResult))))
	d.refresh()
	return batch
}
