/** What the test wallet asks its user before it seals a spend's request with an account's keys. */
import type { Address, Hex } from "viem"

/** One part of a screened spend the user is asked to allow: an amount, a decimal string, of one label. */
export type ConsentPart = { label: Hex; amount: string }

/**
 * What the user is asked to allow: these accounts' keys go, sealed, to this enclave for this spend, which names the exit
 * or the transfer it makes, each amount a decimal string and a screened spend's token its address.
 */
export type ConsentRequest =
	| { accounts: string[]; tee: Address; operation: "sealSpend"; exit: { payee: Address; amount: string; label: Hex } }
	| { accounts: string[]; tee: Address; operation: "sealSpend"; transfer: { to: Hex; amount: string; token: Hex; label: Hex } }
	| { accounts: string[]; tee: Address; operation: "sealSpend"; transferLabels: { to: Hex; token: Hex; parts: ConsentPart[] } }
	| { accounts: string[]; tee: Address; operation: "sealSpend"; exitLabels: { payee: Address; token: Hex; parts: ConsentPart[] } }
