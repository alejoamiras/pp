import type { Address, Hash } from "viem"
import type { CollectFailure } from "../../app/context"
import type { LiveStore } from "../../app/live"
import { BridgeFailure, codeOf, isWalletRefusal, type PageOffers, pageMessageOf, type UiCode } from "../../data/errors"
import { bindL1Send } from "../../data/sends"
import { type CollectFrom, linksOwner } from "./CollectReview"

/** The Ethereum transaction a coded failure names, read as untrusted and lower-cased so one transaction has one spelling. */
const hashOf = (err: unknown): Hash | undefined => {
	const h = typeof err === "object" && err !== null ? (err as { l1TxHash?: unknown }).l1TxHash : undefined
	return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h) ? (h.toLowerCase() as Hash) : undefined
}

export function failureOf(err: unknown, refused: "owner" | "context" | null): CollectFailure {
	if (refused === "owner") return { code: "SENDER_IS_OWNER" }
	if (refused === "context") return { code: "CONTEXT_CHANGED" }
	if (isWalletRefusal(err)) return { code: "WALLET_REJECTED" }
	const txHash = hashOf(err)
	return { code: codeOf(err) ?? "RPC_FAILED", ...(txHash ? { txHash } : {}) }
}

/**
 * The collect's handoff: the confirmed sender, chain and demo choice, and, for a collect that pays `payees` from the
 * owner's address and so links it (`linksOwner`), only with the user's yes to it, since the owner may have signed in
 * since the review.
 */
export function collectHandoff(live: LiveStore, from: CollectFrom, payees: readonly Address[]) {
	const bound = bindL1Send(live.context, from.sender, from.chainId, from.demo)
	let owner = false
	return {
		handoff() {
			if (!from.asOwner && linksOwner(live.context().owner, from.sender, payees)) {
				owner = true
				throw new BridgeFailure("SENDER_IS_OWNER")
			}
			bound.handoff()
		},
		refused: (): "owner" | "context" | null => (owner ? "owner" : bound.refused() ? "context" : null),
	}
}

export const REFRESH_FIRST =
	"Refresh before collecting again: an exit pays out once, so a second collect fails but still costs gas, and sent from another account it also shows that account next to the payee in public."

/** Where the page's sentence for a code speaks of a bridge note, a collect says what it means for an exit. */
export const COLLECT_MESSAGES: Partial<Record<UiCode, string>> = {
	UNCERTAIN: `This page could not confirm whether your collect went out. ${REFRESH_FIRST}`,
	UNKNOWN: `Something went wrong while collecting, and the collect may have gone out. ${REFRESH_FIRST}`,
	REVERTED:
		"The collect reverted on Ethereum and paid nothing. Refresh: if another payer collected this exit first, it shows as Collected.",
	SENDER_IS_OWNER: "Your pool owner signed in with the sending account before the collect went out, so nothing was sent.",
}

/** The sentence on `page` for a collect's failure. */
export const collectMessage = (f: CollectFailure, page: PageOffers): string =>
	f.inBatch
		? "The batch transaction did not pay this exit. Refresh: if another payer collected this exit first, it shows as Collected."
		: (COLLECT_MESSAGES[f.code] ?? pageMessageOf(f.code, page))

/** Outcomes where the collect may be on Ethereum, as is any other one that names a transaction but a revert. */
const COLLECT_UNCONFIRMED: ReadonlySet<UiCode> = new Set(["UNCERTAIN", "UNKNOWN", "MINED_UNREAD"])

export const unconfirmed = (f: CollectFailure): boolean =>
	f.code !== "REVERTED" && (COLLECT_UNCONFIRMED.has(f.code) || f.txHash !== undefined)

/** Every collect transaction that may still pay the exit out, oldest first: the earlier ones', then this failure's own. */
export const pendingOf = (f: CollectFailure | undefined): readonly Hash[] =>
	f === undefined ? [] : [...new Set([...(f.earlier ?? []), ...(unconfirmed(f) && f.txHash ? [f.txHash] : [])])]

/** A collect that may have gone out though the page knows no transaction for it, so only a refresh can tell. */
export const unread = (f: CollectFailure | undefined): boolean =>
	f !== undefined && ((unconfirmed(f) && f.txHash === undefined) || f.unreadEarlier === true)

/**
 * What a row keeps once a retry fails with `f`: earlier collects that may still pay stay on record by
 * hash. An earlier one with no hash to carry stands as it was when the retry sent nothing, since a
 * refused retry says nothing about it, and is kept as `unreadEarlier` under one that did.
 */
export function afterRetry(before: CollectFailure | undefined, f: CollectFailure): CollectFailure {
	if (before && unconfirmed(before) && !before.txHash && !f.txHash && !unconfirmed(f)) return before
	const earlier = pendingOf(before).filter((h) => h !== f.txHash)
	return {
		...f,
		...(earlier.length > 0 ? { earlier } : {}),
		...(unread(before) && !unread(f) ? { unreadEarlier: true as const } : {}),
	}
}
