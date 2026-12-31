/** What the test wallet asks its user before it seals a spend's request with an account's keys and sends it. */
import type { Address, Hex } from "viem"

/** One part of a screened spend the user is asked to allow: an amount, a decimal string, of one label. */
export type ConsentPart = { label: Hex; amount: string }

/**
 * What every spend's request names: these accounts' keys go, sealed, to this enclave, and the wallet then sends the
 * spend once, on this network, its fee paid by `feePayer`, within `withinMs` of the approval, or by `until` (as
 * `Date.now` counts) for a spend the wallet already holds, whose time runs from its first approval.
 */
type Common = {
	accounts: string[]
	tee: Address
	operation: "sealAndSend"
	network: { l1ChainId: number; rollupVersion: string }
	token: Hex
	feePayer: Hex
	sends: { once: true; withinMs: number } | { once: true; until: number }
}

/** What the user is asked to allow: the exit or the transfer the spend makes, each amount a decimal string. */
export type ConsentRequest = Common &
	(
		| { exit: { payee: Address; amount: string; label: Hex } }
		| { transfer: { to: Hex; amount: string; label: Hex } }
		| { transferLabels: { to: Hex; parts: ConsentPart[] } }
		| { exitLabels: { payee: Address; parts: ConsentPart[] } }
	)
