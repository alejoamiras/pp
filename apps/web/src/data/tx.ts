/**
 * What an Aztec action's answer means on screen. Nothing here resends: a dropped transaction stays
 * the user's call once the balances say what happened.
 */
import { codeOf, isUserRejection, type UiCode } from "./errors"
import type { Hex } from "viem"
import type { AztecReceipt, Sent } from "./ports"

export type TxAction = "transferPrivate" | "unshield" | "shield" | "ragequit" | "exitPublic" | "exitPrivate" | "openRequest" | "payRequest"

/** Whether each action's transaction has a public step, read from the contracts' enqueues: only such a transaction can revert. */
export const PUBLIC_STEP: Readonly<Record<TxAction, boolean>> = {
	transferPrivate: false,
	openRequest: false,
	unshield: true,
	shield: true,
	ragequit: true,
	exitPublic: true,
	exitPrivate: true,
	payRequest: true,
}

/** What a reverted send of each action says; any other action reads `TX_REVERTED`. */
const REVERTED: Partial<Record<TxAction, UiCode>> = { unshield: "UNSHIELD_REVERTED", exitPrivate: "WITHDRAW_REVERTED" }

/** `reason` is untrusted chain text: it reaches the screen only through `revertCopy`. */
export type TxOutcome = { ok: true } | { ok: false; code: UiCode; reason?: string; txHash?: Hex }

/** Every answer short of success keeps the transaction's hash when it has one: a later read can find it included. */
export function sentOutcome(action: TxAction, sent: Sent): TxOutcome {
	if (sent.status === "success") return { ok: true }
	if (sent.status === "dropped") return { ok: false, code: "TX_DROPPED", txHash: sent.txHash }
	// Without a hash the wallet's send threw: whether it went out, only a reload and the wallet can tell.
	if (sent.status === "unconfirmed")
		return sent.txHash ? { ok: false, code: "TX_UNCONFIRMED", txHash: sent.txHash } : { ok: false, code: "UNKNOWN" }
	// Aztec includes a transaction with no public call only as succeeded, so this answer is none.
	if (!PUBLIC_STEP[action]) return { ok: false, code: "TX_UNCONFIRMED", txHash: sent.txHash }
	return { ok: false, code: REVERTED[action] ?? "TX_REVERTED", txHash: sent.txHash, ...(sent.reason ? { reason: sent.reason } : {}) }
}

/** Outcomes where the transaction may be on Aztec: never titled as one that did not go through, and nothing is sent after one. */
export const UNCONFIRMED: ReadonlySet<UiCode> = new Set(["TX_UNCONFIRMED", "TX_DROPPED", "UNKNOWN"])

/**
 * A throw before the handoff: the wallet's no, a coded refusal, or a failed read, build or chunk load.
 * The wallet was never asked to send, so an uncoded one or a chunk that failed to load still sent
 * nothing; whether a retry fetches the chunk again is the browser's choice.
 */
export function beforeHandoffOutcome(err: unknown): TxOutcome {
	if (isUserRejection(err)) return { ok: false, code: "WALLET_REJECTED" }
	const code = codeOf(err)
	return { ok: false, code: code === null || code === "PAGE_LOAD_FAILED" ? "NOT_SENT" : code }
}

/** Whether a revert's block is final: the node's finalized block has reached it. An unread tip reaches none. */
export const isFinal = (revertBlock: number, finalized: number | undefined): boolean => finalized !== undefined && finalized >= revertBlock

/** `wait`: the receipt now names a newer block, which must be final in turn. */
export type RevertVerdict = "keep" | "release" | "land" | { wait: number }

/**
 * What a wait after a revert does with the reverted send, given its receipt read after the finalized tip
 * `finalized` (`null`: the read failed). A replaced block can carry the same transaction again, so only a revert
 * the node marks final, in a block the tip has reached, releases; one read included lands. A view that has not
 * caught up reads a revert at that height unmarked, and keeps the wait. `expired`: two views running read the
 * checkpointed tip past the send's deadline (`pastDeadline`), each answered by one server as the page assumes, so
 * no block to come can carry it, and a revert or a drop releases. Otherwise a transaction never read again as
 * included or reverted keeps the wait.
 */
export function revertVerdict(r: AztecReceipt | null, finalized: number, expired = false): RevertVerdict {
	if (r === null || r.status === "pending") return "keep"
	if (r.status === "success") return "land"
	if (expired) return "release"
	if (r.status === "dropped") return "keep"
	if (!isFinal(r.block, finalized)) return { wait: r.block }
	return r.final ? "release" : "keep"
}

/** A checked spend's proof expires at most this long after its anchor block (`SPEND_WINDOW` in `label_check.nr`). */
export const SPEND_WINDOW_S = 1800n

/**
 * Whether a checkpointed tip stamped `checkpointed` is past the deadline of a checked spend that reverted in a block
 * stamped `start`. That block holds the spend's anchor in its archive, so the anchor is no later, and the expiry is
 * at most `start` plus the spend window; checkpoint timestamps only rise, so no later checkpoint can carry the spend.
 * One slot more puts a shallow Ethereum reorganisation's replaced checkpoints behind the tip too.
 */
export const pastDeadline = (start: bigint, slotSeconds: number, checkpointed: bigint): boolean =>
	checkpointed > start + SPEND_WINDOW_S + BigInt(slotSeconds)

/**
 * Actions with a constrained delivery from the account: change, a shield's note and announcement, or an
 * opening's announcement. An exact-chunk ragequit has none, and a payment's note is completed in public.
 */
export const DELIVERS: ReadonlySet<TxAction> = new Set(["transferPrivate", "unshield", "exitPrivate", "shield", "openRequest"])

/**
 * A shield's public debit can fail over the public balance after the wallet proved it. Such a revert holds
 * `DELIVERS` and claims until its block is final and `revertVerdict` releases it.
 */
export const REVERT_WAITS_FINALITY: ReadonlySet<TxAction> = new Set(["shield"])

/**
 * Unshield and private exit re-check the label's roots in public, so either can revert after the wallet proved
 * it and land later on a block that replaces the one it reverted in. After such a revert, these same actions
 * wait, for every account, until it can no longer land: its revert final, or its deadline past (`pastDeadline`).
 */
export const HELD_AFTER_REVERT: ReadonlySet<TxAction> = new Set(["unshield", "exitPrivate"])
