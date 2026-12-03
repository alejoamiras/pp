import { codeOf, messageOf } from "../errors"
import type { AztecAddress } from "../stack-types"

/** One discovered wallet. `key` is per announcement: any wallet can claim any id or name. */
export interface WalletOption {
	readonly key: number
	readonly id: string
	/** Sanitized; still untrusted text, rendered by interpolation only. */
	readonly name: string
	/** A `data:image/png` or `data:image/webp` URI, or absent. */
	readonly icon?: string
	readonly kind: WalletKind
}

/**
 * How the wallet SDK reached the wallet. It decides which artifacts the page registers (`REGISTERED`) and
 * which failure shapes prove a send went nowhere (`NOT_MEMBER_SHAPES`).
 */
export type WalletKind = "extension" | "web"

/**
 * What the app may do with the wallet: the request intersected with the answer. A contract counts only
 * when every scope requested on it came back; a wildcard on either side grants nothing.
 */
export interface Grant {
	readonly accounts: readonly AztecAddress[]
	/** Contracts the app may register and call, in request order. */
	readonly contracts: readonly AztecAddress[]
	/** `scopeKey` of every requested function scope the wallet granted. */
	readonly scopes: ReadonlySet<string>
	/** Contracts whose private events the app may read, in request order. */
	readonly privateEvents: readonly AztecAddress[]
}

export interface AztecConnection {
	/** The connector run this connection belongs to; a later connect, disconnect or remote disconnect supersedes it. */
	readonly epoch: number
	readonly walletName: string
	/** Granted accounts, canonical and deduplicated, in the wallet's order. */
	readonly accounts: readonly AztecAddress[]
	/** The wallet's alias for each of `accounts` that has one (`grantedAliases`); untrusted text, interpolated only. */
	readonly aliases: ReadonlyMap<AztecAddress, string>
	readonly grant: Grant
}

/** What the page calls `account`: the wallet's alias, else its place in the wallet's list. */
export function accountName(c: Pick<AztecConnection, "accounts" | "aliases">, account: AztecAddress): string {
	return c.aliases.get(account) ?? `Account ${c.accounts.indexOf(account) + 1}`
}

/** Shows the user the verification grid; resolves whether it matches the wallet's. */
export type ConfirmEmoji = (emoji: readonly string[]) => Promise<boolean>

export type ConnectErrorCode =
	| "node-unreachable"
	| "chain-mismatch"
	| "no-wallet"
	| "emoji-mismatch"
	| "rejected"
	| "denied"
	| "unauthorized"
	| "disconnected"
	| "no-accounts"
	| "superseded"

/** The only errors whose text reaches the screen; anything else shows a generic line, or the page's own for a part that failed to load. */
export class ConnectError extends Error {
	constructor(
		readonly code: ConnectErrorCode,
		message: string,
	) {
		super(message)
		this.name = "ConnectError"
	}
}

export const supersededError = () => new ConnectError("superseded", "A newer connection attempt replaced this one.")
export const emojiMismatchError = () => new ConnectError("emoji-mismatch", "The codes did not match, so nothing was connected. Try again.")
export const noAccountsError = () => new ConnectError("no-accounts", "The wallet granted no account. Allow at least one, then try again.")

const GENERIC = "Something went wrong while connecting. Try again."

export function connectErrorMessage(err: unknown): string {
	if (err instanceof ConnectError) return err.message
	return codeOf(err) === "PAGE_LOAD_FAILED" ? messageOf("PAGE_LOAD_FAILED") : GENERIC
}
