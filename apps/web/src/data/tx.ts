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
const REVERTED: Partial<Record<TxAction, UiCode>> = {
	unshield: "UNSHIELD_REVERTED",
	exitPrivate: "WITHDRAW_REVERTED",
	exitPublic: "PUBLIC_WITHDRAW_REVERTED",
	payRequest: "PAYMENT_REVERTED",
}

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
	pastExpiry(start + SPEND_WINDOW_S, slotSeconds, checkpointed)

/**
 * Whether a checkpointed tip stamped `checkpointed` is past a transaction's own deadline `expiresAt`: no block from
 * then on can carry it. One slot more, as for `pastDeadline`.
 */
export const pastExpiry = (expiresAt: bigint, slotSeconds: number, checkpointed: bigint): boolean =>
	checkpointed > expiresAt + BigInt(slotSeconds)

/**
 * What a reverted shield holds page-wide, with claims, until its block is final. A send, a shield and a request
 * opening make constrained deliveries from the account (the recipient's note, the shield's note and announcement,
 * the opening's announcement); until the revert is final, one to the shield's recipient or to the intake can fail on
 * the device that proved the shield. Unshield and private exit deliver only change, and a claim its mint, each to its
 * owner unconstrained (`self_delivery`), so none of them can fail that way: they are held so that one wait closes every
 * action `WAIT_FINALITY` names. An exact-chunk ragequit makes no delivery, and a payment's note is completed in public.
 */
export const DELIVERS: ReadonlySet<TxAction> = new Set(["transferPrivate", "unshield", "exitPrivate", "shield", "openRequest"])

/**
 * What a kept revert closes until it can no longer land, each closed action with the code it shows. It ends once
 * `revertVerdict` releases it or the send lands. `timed`: its deadline passing ends it too (`pastDeadline`), sound
 * only for a label-checked spend, whose proof expires `SPEND_WINDOW_S` after an anchor no later than its revert
 * block; a public exit and a request payment set no expiry of their own and stay valid for the protocol's maximum
 * transaction lifetime. `own`: it closes sends from its own account only. `claims`: claims wait too.
 */
export type RevertHold = {
	readonly closes: Readonly<Partial<Record<TxAction, UiCode>>>
	readonly timed: boolean
	readonly own: boolean
	readonly claims: boolean
}

const closing = (actions: Iterable<TxAction>, code: UiCode) => Object.fromEntries([...actions].map((a) => [a, code]))

/**
 * Each action whose public step can fail after the wallet proved it, and that a block replacing the one it reverted
 * in can still carry, holds what a retry could double:
 * - a shield's debit fails over the public balance: delivering sends and claims, page-wide;
 * - unshield and private exit re-check the label's roots: both, page-wide, and a private exit also the public one,
 *   which would pay the same payee again;
 * - a public exit's burn fails over the public balance: a public exit from that account, whose retry shares nothing
 *   with it, so both could pay the payee;
 * - a request payment's debit fails over the public balance, and its intake check over a rotation: a payment from
 *   that account. A retry into the same request shares its completion nullifier, but one into a request opened again
 *   for the same debt, as a rotation forces, shares nothing, so both could pay.
 */
const HOLDS = {
	shield: { closes: closing(DELIVERS, "WAIT_FINALITY"), timed: false, own: false, claims: true },
	unshield: { closes: closing(["unshield", "exitPrivate"], "WAIT_REVERTED"), timed: true, own: false, claims: false },
	exitPrivate: {
		closes: { ...closing(["unshield", "exitPrivate"], "WAIT_REVERTED"), exitPublic: "WAIT_LABEL_WITHDRAW" },
		timed: true,
		own: false,
		claims: false,
	},
	exitPublic: { closes: { exitPublic: "WAIT_PUBLIC_WITHDRAW" }, timed: false, own: true, claims: false },
	payRequest: { closes: { payRequest: "WAIT_PAYMENT" }, timed: false, own: true, claims: false },
} as const satisfies Partial<Record<TxAction, RevertHold>>

/** The actions a revert holds; only these can land after reading reverted, so only these need a landed notice's words. */
export type HeldAction = keyof typeof HOLDS

export const isHeld = (action: TxAction): action is HeldAction => Object.hasOwn(HOLDS, action)

export const REVERT_HOLDS: Readonly<Partial<Record<TxAction, RevertHold>>> = HOLDS
