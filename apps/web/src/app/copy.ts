/**
 * Recovery copy. Never promise recovery from keys alone without the exception: a device restored from
 * keys can show 0 until the wallet restores an earlier handshake. Leaving from keys alone is the ragequit's, so a page
 * that offers none says what a restored device shows, never that one can leave.
 */
import { offersRagequit, ragequitNeedsSpendWallet } from "../data/capabilities"

type Build = Parameters<typeof ragequitNeedsSpendWallet>[0]

const PLAIN_EXCEPTIONS =
	"Two exceptions: if your wallet agreed a private handshake with someone who paid you, those funds stay hidden on a restored device until your wallet restores that handshake's key; and if a device holding your keys spends, claims or opens a payment request and leaves out or garbles the message that delivers the change, the claimed funds or the request, those funds are lost unless that same device still has them."

/** On a page that offers the ragequit, verbatim. */
export const RECOVERY_PLAIN = `You can leave from any device that has your account's keys. ${PLAIN_EXCEPTIONS}`

/** On a page whose ragequit the wallet builds (`ragequitNeedsSpendWallet`), verbatim. */
export const RECOVERY_PLAIN_SPEND_WALLET = `You can leave from any device that has your account's keys, in a wallet that builds spend requests, with the account added to it for the bridge. ${PLAIN_EXCEPTIONS}`

/** On a page that offers none, verbatim. */
export const RECOVERY_PLAIN_NO_EXITS = `Your funds show on any device that has your account's keys. ${PLAIN_EXCEPTIONS}`

const PRECISE_EXCEPTIONS =
	"with two exceptions: balance notes tagged under an interactive handshake that the holder's wallet signed for that note's (sender, holder) pair stay hidden until the wallet imports that handshake's ephemeral key (`eph_pk.x`); and change, a claim or a paid payment request whose log the device that built it withheld or wrote unusably, which only a device holding the account's keys can do (shared keys, delegated proving); such a note is lost unless that device still has it. A wallet that signs interactive handshakes must back up each key. A wallet that cannot sign one, such as the embedded test wallet, is not affected by the first unless the account signed one in another wallet."

/** In the Details drawer of a page that offers the ragequit, and in the README, verbatim; backticks mark code. */
export const RECOVERY_PRECISE = `A holder can always leave from a device restored from the account's keys alone, ${PRECISE_EXCEPTIONS}`

/** In the Details drawer of a page whose ragequit the wallet builds (`ragequitNeedsSpendWallet`), verbatim. */
export const RECOVERY_PRECISE_SPEND_WALLET = `A holder can always leave from a device restored from the account's keys alone, through a wallet that builds spend requests (\`sealSpendRequest\`) once the account is added to it for the bridge, ${PRECISE_EXCEPTIONS}`

/** In the Details drawer of a page that offers none, verbatim; backticks mark code. */
export const RECOVERY_PRECISE_NO_EXITS = `A holder's notes always show on a device restored from the account's keys alone, ${PRECISE_EXCEPTIONS}`

/** The plain recovery sentence of a page with build `t`. */
export function recoveryPlain(t: Build): string {
	if (ragequitNeedsSpendWallet(t)) return RECOVERY_PLAIN_SPEND_WALLET
	return offersRagequit(t) ? RECOVERY_PLAIN : RECOVERY_PLAIN_NO_EXITS
}

/** The precise recovery sentence of a page with build `t`; backticks mark code. */
export function recoveryPrecise(t: Build): string {
	if (ragequitNeedsSpendWallet(t)) return RECOVERY_PRECISE_SPEND_WALLET
	return offersRagequit(t) ? RECOVERY_PRECISE : RECOVERY_PRECISE_NO_EXITS
}
