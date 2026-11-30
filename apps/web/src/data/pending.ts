/**
 * The balance change an Aztec send makes, shown as pending from the click until the page has read the
 * balances after the send landed. A send that fails, or whose outcome is unknown, shows none: only a
 * read says what happened then.
 */
import type { AztecAddress, Origin } from "./stack-types"
import type { TxAction } from "./tx"

/** One balance a send moves; `new-label` is the label a shield creates, unknown until it is read. */
export type Change =
	| { kind: "label"; label: bigint; origin: Origin; delta: bigint }
	| { kind: "public"; delta: bigint }
	| { kind: "new-label"; delta: bigint }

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

/** The two balance reads a send's changes show on. */
export type BalanceRead = "balances" | "public"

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

type At = { label: bigint; origin: Origin }

/** The balances `action` moves; a private send's recipient is another account, so only the label falls. */
export function changesOf(action: TxAction, amount: bigint, at?: At): Change[] {
	const label = (delta: bigint): Change[] => (at ? [{ kind: "label", ...at, delta }] : [])
	switch (action) {
		case "transferPrivate":
		case "ragequit":
		case "exitPrivate":
			return label(-amount)
		case "unshield":
			return [...label(-amount), { kind: "public", delta: amount }]
		case "shield":
			return [
				{ kind: "public", delta: -amount },
				{ kind: "new-label", delta: amount },
			]
		case "exitPublic":
			return [{ kind: "public", delta: -amount }]
	}
}

const readOf = (c: Change): BalanceRead => (c.kind === "public" ? "public" : "balances")

/** The changes still to show on `account`'s balances: none once stopped, and none on a read that landed after the send. */
function unread(activity: Activity | null, account: AztecAddress | null): readonly Change[] {
	if (activity === null || activity.from !== account || activity.stopped) return []
	return activity.changes.filter((c) => !activity.read?.includes(readOf(c)))
}

/** The pending change to one of `account`'s balances, `0n` when none. */
export function pendingDelta(activity: Activity | null, account: AztecAddress | null, of: At | "public" | "new-label"): bigint {
	return unread(activity, account).reduce((sum, c) => (matches(c, of) ? sum + c.delta : sum), 0n)
}

/** The pending change to `account`'s private total: every label it moves, the one a shield creates included. */
export function pendingPrivate(activity: Activity | null, account: AztecAddress | null): bigint {
	return unread(activity, account).reduce((sum, c) => (c.kind === "public" ? sum : sum + c.delta), 0n)
}

function matches(c: Change, of: At | "public" | "new-label"): boolean {
	if (typeof of === "string") return c.kind === of
	return c.kind === "label" && c.label === of.label && c.origin === of.origin
}
