import type { UiCode } from "./errors"

/** Who holds the page's Aztec send: a token send (`useTx`) or a claim (the bridge driver). */
export type SendHolder = "send" | "claim"

/**
 * The page's one Aztec send at a time. Each constrained delivery from an account proves the one before
 * it, so a second send proved while one is out fails in the wallet, or reuses its delivery index and is
 * refused by the node. Change, claims and openings are self-delivered on one tag sequence per account, so
 * a second one proved while the first is out can take the same index and land, both under one tag that
 * links them. Memory only, one per page.
 */
export interface SendLock {
	holder(): SendHolder | null
	/** Takes the lock, or `null` while it is held. The release frees only this taking, and only once. */
	take(holder: SendHolder): (() => void) | null
	/** For `useSyncExternalStore`: called after every take and release. */
	subscribe(onChange: () => void): () => void
}

export function createSendLock(): SendLock {
	let held: { holder: SendHolder } | null = null
	const listeners = new Set<() => void>()
	const changed = () => {
		for (const l of listeners) l()
	}
	return {
		holder: () => held?.holder ?? null,
		take(holder) {
			if (held !== null) return null
			const mine = { holder }
			held = mine
			changed()
			return () => {
				if (held !== mine) return
				held = null
				changed()
			}
		},
		subscribe(onChange) {
			listeners.add(onChange)
			return () => void listeners.delete(onChange)
		},
	}
}

/** What a send refused for the lock says: which kind of send it waits for. */
export const busyCode = (holder: SendHolder): UiCode => (holder === "claim" ? "CLAIM_BUSY" : "TX_BUSY")
