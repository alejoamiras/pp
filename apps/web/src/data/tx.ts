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

/**
 * Each constrained delivery from an account proves the one before it, so a revert that dropped one makes the
 * account's next delivery fail in the wallet until that block is final. Final means the node's finalized block
 * has reached it, as the wallet's PXE frees a reverted tx's delivery only then; an unread one is not final.
 */
export const isFinal = (revertBlock: number, finalized: number | undefined): boolean => finalized !== undefined && finalized >= revertBlock

/** `wait`: the receipt now names a newer block, which must be final in turn. */
export type RevertVerdict = "keep" | "release" | "land" | { wait: number }

/**
 * What the finality wait does with a reverted send once the finalized tip `finalized` reached its block, given its
 * receipt read after that tip (`null`: the read failed). A replaced block can carry the same transaction again, so
 * only a revert the node marks final, in a block the tip has reached, releases; one read included lands. A view
 * that has not caught up reads a revert at that height unmarked, and keeps the wait. A transaction never read again
 * as included or reverted, pending or dropped alike, keeps the wait until a reload.
 */
export function revertVerdict(r: AztecReceipt | null, finalized: number): RevertVerdict {
	if (r === null || r.status === "pending") return "keep"
	if (r.status === "success") return "land"
	if (!isFinal(r.block, finalized)) return { wait: r.block }
	return r.final ? "release" : "keep"
}

/**
 * Actions with a constrained delivery from the account: change, a shield's note and announcement, or an
 * opening's announcement. An exact-chunk ragequit has none, and a payment's note is completed in public.
 */
export const DELIVERS: ReadonlySet<TxAction> = new Set(["transferPrivate", "unshield", "exitPrivate", "shield", "openRequest"])

/**
 * Delivering actions whose public step can revert after the wallet proved them: unshield and exit re-check
 * the label's roots, and a shield's debit fails over the public balance. Such a revert holds `DELIVERS`
 * until its block is final and `revertVerdict` releases it.
 */
export const REVERT_WAITS_FINALITY: ReadonlySet<TxAction> = new Set(["unshield", "exitPrivate", "shield"])
