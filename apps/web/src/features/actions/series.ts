/**
 * A send across several labels as the dialog runs it: one transaction after another, each its own wallet
 * approval, the next only once the last landed and its balances were read. What is left after a stop is
 * offered again only when none of it can still land.
 */
import type { Hex } from "viem"
import type { AspRecordFacts, UiCode } from "../../data/errors"
import { type Change, changesOf } from "../../data/pending"
import type { AztecPort, IntentHooks, Sent } from "../../data/ports"
import { checkedBatch, type LabelSend } from "../../data/send-plan"
import type { AztecAddress } from "../../data/stack-types"
import { UNCONFIRMED } from "../../data/tx"

/** Transactions one send may take, so at most this many wallet approvals. */
export const MAX_TXS = 3

/** One transaction of a send: its label sends, their sum, and the balances it moves on this page. */
export interface SeriesStep {
	sends: readonly LabelSend[]
	amount: bigint
	changes: readonly Change[]
}

/** The planned `txs` as the steps a dialog runs, each part moving the balances `changeOf` says. */
export function stepsOf(txs: readonly (readonly LabelSend[])[], changeOf: (s: LabelSend) => Change[]): SeriesStep[] {
	return txs.map((sends) => ({
		sends,
		amount: sends.reduce((sum, s) => sum + s.amount, 0n),
		changes: sends.flatMap(changeOf),
	}))
}

/** What a send's part moves on this page: its label, unless it goes to `from` itself. */
export const sendChanges =
	(from: AztecAddress, to: AztecAddress) =>
	(s: LabelSend): Change[] =>
		to === from ? [] : changesOf("transferPrivate", s.amount, s)

/**
 * One step's transaction: from one label through `transferPrivate`, whose `transfer_private` proves fewer circuits
 * than the batch entry for the same effects; from two or more through `transferBatch`. Every step is checked as a
 * batch first (its part count, a repeated label, each amount's range), so one label keeps those refusals.
 * @throws RangeError as `checkedBatch`, before anything is read
 */
export async function sendStep(
	aztec: Pick<AztecPort, "transferPrivate" | "transferBatch">,
	from: AztecAddress,
	to: AztecAddress,
	sends: readonly LabelSend[],
	on: IntentHooks,
): Promise<Sent> {
	const rows = checkedBatch(sends)
	const [only] = rows
	if (only && rows.length === 1) return aztec.transferPrivate(from, { to, amount: only.amount, label: only.label }, on)
	return aztec.transferBatch(from, { to, sends: rows }, on)
}

/** What one transaction came to; `stopped`: the user stopped it before the wallet held it. */
export type StepResult =
	| { kind: "landed"; read: boolean; txHash?: Hex }
	| { kind: "failed"; code: UiCode; reason?: string; txHash?: Hex; facts?: AspRecordFacts }
	| { kind: "stopped" }

export type StepFailure = Extract<StepResult, { kind: "failed" }>

/**
 * How a send ended. `landed` counts its first transactions, which landed; `rest` is what was not sent.
 * - `failed`: nothing landed and nothing can, so the form comes back as it was.
 * - `partial`: some landed and the rest cannot; `failure` is null when the user stopped it (`stopped`) or the last
 *   landed after another answer, with its balances read, and the series had already ended.
 * - `paused`: the last one landed but its balances were not read in time; the rest waits for a read.
 * - `held`: the last one may still land, so nothing more is offered.
 */
export type SeriesEnd =
	| { kind: "done"; read: boolean }
	| { kind: "failed"; failure: StepFailure }
	| { kind: "partial"; landed: number; sent: bigint; rest: bigint; failure: StepFailure | null; stopped: boolean }
	| { kind: "paused"; landed: number; sent: bigint; rest: bigint }
	| { kind: "held"; landed: number; sent: bigint; failure: StepFailure }

/** `results` in step order, the last where the send stopped; the steps before it all landed. */
export function seriesEnd(steps: readonly SeriesStep[], results: readonly StepResult[]): SeriesEnd {
	const landed = results.filter((r) => r.kind === "landed").length
	const sent = steps.slice(0, landed).reduce((sum, s) => sum + s.amount, 0n)
	const rest = steps.reduce((sum, s) => sum + s.amount, 0n) - sent
	const last = results.at(-1)
	if (last?.kind === "landed") {
		if (landed === steps.length) return { kind: "done", read: last.read }
		return last.read ? { kind: "partial", landed, sent, rest, failure: null, stopped: false } : { kind: "paused", landed, sent, rest }
	}
	const failure = last?.kind === "failed" ? last : null
	if (failure && UNCONFIRMED.has(failure.code)) return { kind: "held", landed, sent, failure }
	if (failure && landed === 0) return { kind: "failed", failure }
	return { kind: "partial", landed, sent, rest, failure, stopped: failure === null }
}

/**
 * Rough minutes from the first approval to the last balance read: proving grows with each label, then a
 * block and a read per transaction. Nulo 1.3.0 took 28 s to send one label and 73 s for four.
 */
export function sendMinutes(steps: readonly { sends: readonly unknown[] }[]): number {
	const seconds = steps.reduce((sum, s) => sum + 30 + 15 * s.sends.length, 0)
	return Math.max(1, Math.ceil(seconds / 60))
}
