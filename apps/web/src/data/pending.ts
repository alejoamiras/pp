/**
 * The balance change an Aztec send makes, shown as pending from the click until the page has read the
 * balances after the send landed. A send that fails, or whose outcome is unknown, shows none: only a
 * read says what happened then.
 */
import type { AztecAddress } from "./stack-types"
import type { TxAction } from "./tx"

/** One balance a send moves: a private label. */
export type Change = { kind: "label"; label: bigint; delta: bigint }

/**
 * `wallet`: the wallet holds the request, which covers the user's approval and its proving, since the
 * wallet says nothing until it has sent. `included`: in a proposed block, with the balances being read.
 */
export type Stage = "preparing" | "wallet" | "sent" | "included"

export interface Activity {
	action: TxAction
	from: AztecAddress
	/** What the send moves, positive. */
	amount: bigint
	changes: readonly Change[]
	stage: Stage
	/** The balance reads that landed after the send did: those balances already carry its change. */
	read?: readonly BalanceRead[]
	/** Stopped before the wallet held it: it moves nothing, and keeps the lock only until its last read returns. */
	stopped?: boolean
}

/** The balance reads a send's changes show on, each its query's key. */
export type BalanceRead = "balances"

/** A checked spend before its handoff, while it waits for the page's next allow-list load. */
export const LIST_WAIT_COPY = {
	title: "Waiting for the approval list to load",
	body: "The page loads it in the background, and your transaction goes on once it has. Nothing is sent before then.",
}

/** What a send in flight is waiting on, for the dialog and the balances' status line alike. */
export const STAGE_COPY: Record<Stage, { title: string; body: string }> = {
	preparing: { title: "Preparing the transaction", body: "Your Aztec wallet asks you to approve it next." },
	wallet: {
		title: "Approve it in your Aztec wallet",
		body: "Once you approve, your wallet proves it, which often takes half a minute or more.",
	},
	sent: { title: "Sent: waiting for an Aztec block", body: "Usually a few seconds." },
	included: { title: "In an Aztec block: updating your balances", body: "Your balances show the change once they are read." },
}

type At = { label: bigint }

/** The balances a send of `amount` from label `at` moves: only that label falls, as a private send's recipient is another account. */
export function changesOf(amount: bigint, at?: At): Change[] {
	return at ? [{ kind: "label", ...at, delta: -amount }] : []
}

/** The changes still to show on `account`'s balances: none once stopped, and none once a read landed after the send. */
function unread(activity: Activity | null, account: AztecAddress | null): readonly Change[] {
	if (activity === null || activity.from !== account || activity.stopped) return []
	return activity.read?.includes("balances") ? [] : activity.changes
}

/** The pending change to `account`'s balance of label `of`, `0n` when none. */
export function pendingDelta(activity: Activity | null, account: AztecAddress | null, of: At): bigint {
	return unread(activity, account).reduce((sum, c) => (c.label === of.label ? sum + c.delta : sum), 0n)
}

/** The pending change to `account`'s private total: every private label it moves. */
export function pendingPrivate(activity: Activity | null, account: AztecAddress | null): bigint {
	return unread(activity, account).reduce((sum, c) => sum + c.delta, 0n)
}
