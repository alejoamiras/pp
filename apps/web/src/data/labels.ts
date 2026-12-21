/**
 * What a private label's allow-list state means on screen. ABSENT is the snapshot server's claim, while ACTIVE
 * is proved by a path to the posted root. One snapshot also cannot tell a label never approved from one
 * dropped. So an absent label reads as not enabled yet, never as revoked or removed, with a fresh read
 * offered and no advice to leave: an absence alone never recommends a public exit. Leaving to Ethereum
 * never reads the allow list, so ragequit stays open in every state. A shield's or a paid request's
 * label never reaches here: its notes are public notes, which no protected spend selects.
 */
import type { LabelState } from "./stack-types"
import type { Tone } from "../ui"
import { type AllowListCode, messageOf } from "./errors"
import { NO_LIST_CODES } from "./list-post"
import type { TxAction } from "./tx"

export interface LabelView {
	text: string
	tone: Tone
	meaning: string
	can: { send: boolean; unshield: boolean; ragequit: boolean }
	/** Why send and unshield are closed; empty when they are open. */
	reason: string
	/** Offer a fresh read of the allow list beside the ragequit. */
	checkAgain: boolean
}

const CLOSED = { send: false, unshield: false, ragequit: true }

/**
 * Whether `view` lets its label pay through `action`: a send by `can.send`, an unshield or a private exit by
 * `can.unshield`. A label row and a spend across labels both ask this, so neither spends a label the other refuses.
 */
export const labelOpen = (action: Extract<TxAction, "transferPrivate" | "unshield" | "exitPrivate">, view: LabelView): boolean =>
	action === "transferPrivate" ? view.can.send : view.can.unshield

/**
 * `state` as a label shows it. `spends`: whether the build offers Send and Unshield, the spends the state opens; where it
 * does not, no meaning promises either and an absent label offers no fresh read, which would open nothing.
 */
export function labelView(state: LabelState, spends = true): LabelView {
	const either = (offered: string, plain: string) => (spends ? offered : plain)
	if (state === "ACTIVE")
		return {
			text: "Enabled",
			tone: "ok",
			meaning: either("In the posted allow list: Send and Unshield work.", "In the posted allow list."),
			can: { send: true, unshield: true, ragequit: true },
			reason: "",
			checkAgain: false,
		}
	if (state === "STALE_ROOT")
		return {
			text: "List out of date",
			tone: "wait",
			meaning: `The list this page read is not the one posted on Aztec.${either(" Send and Unshield wait until the page reads the posted list.", "")}`,
			can: CLOSED,
			reason: "Send and Unshield wait until the page reads the posted list",
			checkAgain: false,
		}
	return {
		text: "Not enabled yet",
		tone: "wait",
		meaning: `Not in the allow list this page last read, which does not show the label was dropped.${either(" Send and Unshield open once it is in. Check again later.", "")}`,
		can: CLOSED,
		reason: "Send and Unshield open once the label is in the allow list",
		checkAgain: spends,
	}
}

const FAILURE_TEXT: Record<AllowListCode, string> = {
	LIST_TIMEOUT: "Allow list timed out",
	LIST_MISMATCH: "Allow list does not match the chain",
	LIST_OVERSIZED: "Allow list too large",
	LIST_CANCELLED: "Check stopped",
	LIST_UNAVAILABLE: "Allow list unavailable",
	LIST_RESETTING: "Allow list being reset",
	LIST_NOT_POSTED: "No allow list yet",
}

/** The failures whose sentence tells the user to check again, without that advice. */
const WITHOUT_RECHECK: Partial<Record<AllowListCode, string>> = {
	LIST_TIMEOUT: "The allow list took too long to download, so no label was checked.",
	LIST_CANCELLED: "You stopped the allow-list check.",
}

/**
 * A label whose list could not be checked: its state is unknown, so only the ragequit stays open. A
 * record with no list waits for a post, which the next refresh reads: nothing to check again. `spends` as
 * `labelView` takes it: where the build offers neither spend, no check is offered or advised.
 */
export function listFailureView(code: AllowListCode, spends = true): LabelView {
	const waiting = NO_LIST_CODES.has(code)
	return {
		text: FAILURE_TEXT[code],
		tone: code === "LIST_CANCELLED" ? "neutral" : waiting ? "wait" : "bad",
		meaning: spends ? messageOf(code) : (WITHOUT_RECHECK[code] ?? messageOf(code)),
		can: CLOSED,
		reason: waiting
			? "Send and Unshield wait for the next allow-list post"
			: "Send and Unshield wait until the allow list can be checked",
		checkAgain: spends && code !== "LIST_UNAVAILABLE" && !waiting,
	}
}
