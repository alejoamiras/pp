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
	/** Say that the page's background load tries the list again by itself. */
	retrying: boolean
}

const CLOSED = { send: false, unshield: false, ragequit: true }

/**
 * Whether `view` lets its label pay through `action`: a send by `can.send`, an unshield or a private exit by
 * `can.unshield`. A label row and a spend across labels both ask this, so neither spends a label the other refuses.
 */
export const labelOpen = (action: Extract<TxAction, "transferPrivate" | "unshield" | "exitPrivate">, view: LabelView): boolean =>
	action === "transferPrivate" ? view.can.send : view.can.unshield

/**
 * Which of the spends a label's allow-list state opens the build offers, Send, Unshield and the private withdrawal
 * (`labelSpendsOf`).
 */
export type LabelSpends = { readonly send: boolean; readonly unshield: boolean; readonly exit: boolean }

export const BOTH_SPENDS: LabelSpends = { send: true, unshield: true, exit: true }
export const NO_SPENDS: LabelSpends = { send: false, unshield: false, exit: false }

/**
 * The offered spends as a sentence's subject, with the verb `plural` or, for one spend, `single`; `null` for none. The
 * withdrawal is named only where Unshield is not offered, which otherwise stands for both. A reason on a closed button
 * names Send and Unshield where none is offered, since the build's own refusal goes before it.
 */
function spendsDo(s: LabelSpends, plural: string, single: string): string | null {
	const names = [...(s.send ? ["Send"] : []), ...(s.unshield ? ["Unshield"] : s.exit ? ["Withdraw to Ethereum"] : [])]
	return names.length === 0 ? null : `${names.join(" and ")} ${names.length === 1 ? single : plural}`
}

const reasonOf = (s: LabelSpends, plural: string, single: string, rest: string): string =>
	`${spendsDo(s, plural, single) ?? `Send and Unshield ${plural}`} ${rest}`

/**
 * `state` as a label shows it. `spends`: the spends the state opens that the build offers; no meaning promises one it
 * does not, and where it offers neither, an absent label offers no fresh read, which would open nothing.
 */
export function labelView(state: LabelState, spends: LabelSpends = BOTH_SPENDS): LabelView {
	if (state === "ACTIVE") {
		const work = spendsDo(spends, "work", "works")
		return {
			text: "Enabled",
			tone: "ok",
			meaning: work ? `In the posted allow list: ${work}.` : "In the posted allow list.",
			can: { send: true, unshield: true, ragequit: true },
			reason: "",
			checkAgain: false,
			retrying: false,
		}
	}
	if (state === "STALE_ROOT") {
		const wait = spendsDo(spends, "wait", "waits")
		return {
			text: "List out of date",
			tone: "wait",
			meaning: `The list this page read is not the one posted on Aztec.${wait ? ` ${wait} until the page reads the posted list.` : ""}`,
			can: CLOSED,
			reason: reasonOf(spends, "wait", "waits", "until the page reads the posted list"),
			checkAgain: false,
			retrying: false,
		}
	}
	const open = spendsDo(spends, "open", "opens")
	return {
		text: "Not enabled yet",
		tone: "wait",
		meaning: `Not in the allow list this page last read, which does not show the label was dropped.${open ? ` ${open} once it is in. Check again later.` : ""}`,
		can: CLOSED,
		reason: reasonOf(spends, "open", "opens", "once the label is in the allow list"),
		checkAgain: open !== null,
		retrying: false,
	}
}

const FAILURE_TEXT: Record<AllowListCode, string> = {
	LIST_TIMEOUT: "Allow list timed out",
	LIST_MISMATCH: "Allow list does not match the chain",
	LIST_OVERSIZED: "Allow list too large",
	LIST_CANCELLED: "Check stopped",
	LIST_UNAVAILABLE: "Allow list unavailable",
	LIST_LOADING: "Loading the allow list",
	LIST_RESETTING: "Allow list being reset",
	LIST_NOT_POSTED: "No allow list yet",
}

/** The failures whose sentence tells the user to check again, without that advice. */
const WITHOUT_RECHECK: Partial<Record<AllowListCode, string>> = {
	LIST_CANCELLED: "You stopped the allow-list check.",
}

/** The failures the page's background load tries again by itself. */
const RETRIED: ReadonlySet<AllowListCode> = new Set(["LIST_TIMEOUT", "LIST_MISMATCH", "LIST_OVERSIZED", "LIST_UNAVAILABLE"])

/**
 * A label whose list could not be checked: its state is unknown, so only the ragequit stays open. A
 * record with no list waits for a post, which the next refresh reads: nothing to check again. `spends` as
 * `labelView` takes it: where the build offers neither spend, no check is offered or advised.
 */
export function listFailureView(code: AllowListCode, spends: LabelSpends = BOTH_SPENDS): LabelView {
	const waiting = NO_LIST_CODES.has(code)
	const any = spends.send || spends.unshield || spends.exit
	const loading = code === "LIST_LOADING"
	return {
		text: FAILURE_TEXT[code],
		tone: code === "LIST_CANCELLED" ? "neutral" : waiting || loading ? "wait" : "bad",
		meaning: any ? messageOf(code) : (WITHOUT_RECHECK[code] ?? messageOf(code)),
		can: CLOSED,
		reason: reasonOf(
			spends,
			"wait",
			"waits",
			waiting ? "for the next allow-list post" : loading ? "until the allow list loads" : "until the allow list can be checked",
		),
		checkAgain: any && code === "LIST_CANCELLED",
		retrying: any && RETRIED.has(code),
	}
}
