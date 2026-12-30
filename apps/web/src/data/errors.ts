/**
 * Error codes to the sentences the page shows. Only these sentences reach the screen: a lower error's
 * message, a wallet's wording or a revert string is never displayed.
 */
import type { BridgeClientErrorCode, StaleRootCode } from "./stack-types"
import type { PayeeRefusal } from "./parse"
import type { RequestCodeRefusal } from "./request-code"
import type { WalletKind } from "./wallet/types"
import type { SpendWalletRefusal, WalletRefusal } from "@pp/bridge-core/wallet-schema"

/** Outcomes the app names itself, beside bridge-core's closed set. */
export type AppCode =
	/** The pool shows a note neither unspent nor spent (an exit under way, or a reading that missed it): read again. */
	| "NOTE_UNREAD"
	| "PROVE_TIMEOUT"
	| "PROVE_FAILED"
	| "CONTEXT_CHANGED"
	| "WALLET_REJECTED"
	| "CLAIM_REVERTED"
	| "CLAIM_FAILED"
	| ClaimS1Code
	| SpendCode
	| CollectCode
	| AspRecordCode
	| BuildCode
	| PinCode
	| "NOT_GRANTED"
	| "SPONSOR_EMPTY"
	| "AZTEC_NOT_CONNECTED"
	| "AMOUNT_INVALID"
	| "NOTE_NOT_BRIDGEABLE"
	| "OVER_BRIDGEABLE"
	| "SELECTION_CHANGED"
	| "PAYEE_INVALID"
	| "SESSION_CLOSED"
	| "NO_SENDER"
	| "TX_REVERTED"
	| "UNSHIELD_REVERTED"
	| "UNSHIELD_PUBLIC_NOTES_REVERTED"
	| "WITHDRAW_REVERTED"
	| "PUBLIC_WITHDRAW_REVERTED"
	| "PAYMENT_REVERTED"
	| "TX_DROPPED"
	| "TX_UNCONFIRMED"
	| "TX_UNSETTLED"
	| "TX_UNSETTLED_NO_HASH"
	| "WAIT_FINALITY"
	| "WAIT_REVERTED"
	| "WAIT_LABEL_WITHDRAW"
	| "WAIT_PUBLIC_WITHDRAW"
	| "WAIT_PAYMENT"
	| "TX_BUSY"
	| "CLAIM_BUSY"
	| "BRIDGE_UNAVAILABLE"
	| AllowListCode
	| "LABEL_ABSENT"
	| "OVER_NOTE_CAP"
	| "OVER_TX_LIMIT"
	| "OVER_PUBLIC_BALANCE"
	| "LIST_STALE"
	| "LIST_MOVED"
	| "KEYSTORE_MISMATCH"
	| "KEYS_REGISTERED_ELSEWHERE"
	| "REGISTER_FROM_OWNER"
	| "REGISTER_NO_ETH"
	| "SENDER_NO_ETH"
	| "WALLET_CANNOT_SEND"
	| "REGISTRATION_REPLACED"
	| "REGISTRATION_UNREAD"
	| "REGISTRATION_STALLED"
	| "CLAIMABLE_UNREAD"
	| "NOT_SENT"
	| "PAGE_LOAD_FAILED"
	| "PROVING_FILES_FAILED"
	| "REQUEST_UNKNOWN"
	| "REQUEST_STALE"
	| "REQUEST_PAID"
	| "PAYMENT_AMOUNT_INVALID"
	| "INTAKE_PAUSED"
	| "PAYMENT_PAUSED"
	| "EVENTS_UNREADABLE"
	| DepositCode
	| "UNKNOWN"

/** Why a claim whose transaction publishes an S1 stopped with nothing sent: its anchor, or the enclave signer's answer. */
export type ClaimS1Code =
	| "CLAIM_ANCHOR_STALE"
	| "SIGNER_UNREACHABLE"
	| "SIGNER_CHECK_TIMED_OUT"
	| "SIGNER_BUSY"
	| "SIGNER_CAP_REACHED"
	| "SIGNER_REFUSED"
	| "SIGNER_UNPINNED"
	| "SIGNER_UNTRUSTED"
	| "SIGNER_KEY_PENDING"

/**
 * Why a spend the wallet builds and seals (`sealSpendRequest`) stopped with nothing sent: the wallet's refusal, each
 * by its own name but `DEPLOYMENT_MISMATCH`, which the page's own code of that name already says of the page; its
 * missing method or any other failure of the call; the enclave's limit for a ragequit's notes; or the wallet's refusal
 * of its send, which also sent nothing.
 */
export type SpendCode =
	| Exclude<SpendWalletRefusal, "DEPLOYMENT_MISMATCH">
	| "WALLET_DEPLOYMENT_MISMATCH"
	| "SPEND_SEAL_MISSING"
	| "SPEND_SEAL_FAILED"
	| "RAGEQUIT_CAP_REACHED"
	| "SEND_CAP_REACHED"
	| "EXIT_CAP_REACHED"
	| "SPEND_SEND_REFUSED"
	| "SPEND_EXIT_UNSUPPORTED"
	| "SPEND_WALLET_STUCK"
	| "SPEND_UNKNOWN"

/**
 * Why a collect co-signed by the enclave signer's policy sent nothing, beside the signer's own answers (`ClaimS1Code`):
 * the policy refused the exit; the exit's transaction published no S1; or a part of its settle request is not yet in
 * the archive Ethereum has finalized. A Collect all leaves such an exit out and sends the rest.
 */
export type CollectCode = "COLLECT_REFUSED" | "COLLECT_UNSIGNED_EXIT" | "COLLECT_NOT_FINAL"

/**
 * Why the ASP's signed record could not vouch for a private send, so nothing was sent: none could be read, it is too
 * old, it does not fit the chain, it did not pass the checks for this bridge (a key, binding or lists not the
 * bridge's or the record's own, or a window the page's margin fills), or it leaves the label out, which the posted
 * allow list and both records' Ethereum blocks explain (not on the list, on it only in a post older than the record,
 * on it in a post the record is behind, or the posted list unreadable), or the wallet leaves out a label the page's own
 * check found on the same record.
 */
export type AspRecordCode =
	| "ASP_RECORD_MISSING"
	| "ASP_RECORD_STALE"
	| "ASP_RECORD_UNFIT"
	| "ASP_RECORD_UNTRUSTED"
	| "ASP_LABEL_UNLISTED"
	| "ASP_LABEL_BEHIND"
	| "ASP_LABEL_UNCHECKED"
	| "WALLET_LABEL_REFUSED"

/** The page's code for the wallet's refusal `r` of a spend. */
export const spendRefusalCode = (r: SpendWalletRefusal): SpendCode => (r === "DEPLOYMENT_MISMATCH" ? "WALLET_DEPLOYMENT_MISMATCH" : r)

/** An action the build refuses before any wallet request (`BuildRefusal`): it bundles no exit co-signer, or pins S1s. */
export type BuildCode = "READ_ONLY" | "EXITS_UNAVAILABLE" | "UNSIGNED_OUTPUTS" | "REQUESTS_UNPAYABLE"

/**
 * The failures of the wallet's discovery pin to S1s (bridge-core's `DiscoveryPinFailure`). Pinning builds run on the
 * local chain alone, as the manifest's signer rule requires, so their copy speaks of a local network.
 */
export type PinCode = "SYNCED_BEFORE_PIN" | "PIN_DIFFERS" | "PIN_NOT_READ_BACK"

/** The pin's failures a read can meet: the wallet's state, which only clearing its data or reloading mends. */
const PIN_FAILURES: ReadonlySet<string> = new Set<PinCode>(["SYNCED_BEFORE_PIN", "PIN_DIFFERS", "PIN_NOT_READ_BACK"])

/** The pin's failure that failed `err`, or `null` when the wallet's discovery pin did not. */
export function pinCodeOf(err: unknown): PinCode | null {
	const code = codeOf(err)
	return code !== null && PIN_FAILURES.has(code) ? (code as PinCode) : null
}

/** Whether the wallet's discovery pin failed `err`, so no retry or read on its own can mend it. */
export const isPinFailure = (err: unknown): boolean => pinCodeOf(err) !== null

/** Why a deposit was refused before any wallet prompt, or stopped at one of its steps. */
export type DepositCode =
	| "DEPOSIT_ASSET_MISMATCH"
	| "DEPOSIT_AMOUNT_INVALID"
	| "DEPOSIT_BELOW_MINIMUM"
	| "DEPOSIT_ABOVE_MAXIMUM"
	| "DEPOSIT_CHECK_FAILED"
	| "DEPOSIT_FROM_OWNER"
	| "DEPOSIT_STEP_REFUSED"
	| "DEPOSIT_UNCERTAIN"
	| "DEPOSIT_PENDING"
	| "DEPOSIT_ACCOUNT_PENDING"
	| "DEPOSIT_NOT_MINED"
	| "DEPOSIT_STEP_REVERTED"
	| "DEPOSIT_EFFECT_FAILED"
	| "DEPOSIT_STEP_REPLACED"
	| "DEPOSIT_QUOTE_CHANGED"
	| "DEPOSIT_ALLOWANCE_CHANGED"

/**
 * Why a label could not be checked. The page's background load tries a list that timed out, did not match the
 * chain or was larger than any list can be again once its backoff has passed, one whose load was stopped only after
 * a Check again (`HELD_LIST_CODES`), and an unavailable one at its next load. A list not loaded yet is loading. A
 * record that carries no list, before the first post or while the list is being reset, checks nothing until a post.
 */
export type AllowListCode =
	| "LIST_TIMEOUT"
	| "LIST_MISMATCH"
	| "LIST_OVERSIZED"
	| "LIST_CANCELLED"
	| "LIST_UNAVAILABLE"
	| "LIST_LOADING"
	| "LIST_RESETTING"
	| "LIST_NOT_POSTED"

export const HELD_LIST_CODES: ReadonlySet<AllowListCode> = new Set(["LIST_TIMEOUT", "LIST_MISMATCH", "LIST_OVERSIZED", "LIST_CANCELLED"])

export type UiCode = BridgeClientErrorCode | AppCode

/** Why the wallet sealed nothing for the enclave, each with what to do next; the wallet's code is never shown. */
export const WALLET_REFUSAL_MESSAGES: Record<WalletRefusal, string> = {
	INVALID_REQUEST: "Your wallet could not read this page's request, so it sealed nothing. Reload the page, then try again.",
	PIN_MISSING: "Your wallet has no enclave pinned for this bridge, so it sealed nothing. Use a wallet set up for this bridge.",
	L1_UNAVAILABLE:
		"Your wallet could not check the enclave on Ethereum, so it sealed nothing. Check its Ethereum connection, then try again.",
	DEPLOYMENT_MISMATCH:
		"The bridge on Ethereum is not the one your wallet is set up for, so it sealed nothing. Use this bridge's own app and wallet setup.",
	CODE_MISMATCH: "A contract behind the enclave does not run the bridge's code, so your wallet sealed nothing. Do not try again.",
	PCR0_REFUSED: "The enclave registry trusts an enclave build your wallet does not, so it sealed nothing. Do not try again.",
	TEE_NOT_REGISTERED: "The enclave this page named is not registered, so your wallet sealed nothing. Reload the page, then try again.",
	ENC_KEY_INVALID: "The enclave's registered key is not one your wallet accepts, so it sealed nothing. Do not try again.",
	CONSENT_DENIED: "You declined in your wallet, so nothing was sent. Try again when you are ready.",
	ACCOUNT_NOT_HELD: "The connected wallet does not hold this note's account. Connect the wallet that holds it.",
	ACCOUNT_NOT_DEDICATED:
		"This account was not added to your wallet for the bridge, so its key stays in the wallet. Use an account added for the bridge.",
}

/**
 * What the page knows when an `AspRecordCode` is said: the record's age and the oldest a private send or withdrawal
 * takes, and the label.
 */
export type AspRecordFacts = { ageMin?: number; limitMin?: number; label?: string }

const labelOr = (f: AspRecordFacts, named: (label: string) => string, unnamed: string) => (f.label === undefined ? unnamed : named(f.label))

const ASP_RECORD_SENTENCES: Record<AspRecordCode, (f: AspRecordFacts) => string> = {
	ASP_RECORD_MISSING: () =>
		"No signed allow list could be read, so the enclave cannot check this transaction. Nothing was sent. Try again in a few minutes. Leave to Ethereum (ragequit) still works without it.",
	ASP_RECORD_STALE: (f) =>
		`${f.ageMin === undefined || f.limitMin === undefined ? "The signed allow list the server sent is older than a private send or withdrawal takes." : `The signed allow list the server sent is ${f.ageMin} min old, and a private send or withdrawal takes one up to ${f.limitMin} min old.`} Nothing was sent. A new one is signed about every 5 minutes; try again then.`,
	ASP_RECORD_UNFIT: () =>
		"The signed allow list the server sent does not fit the chain right now, so it was not used. Nothing was sent. Try again in a few minutes.",
	ASP_RECORD_UNTRUSTED: () =>
		"The signed allow list the server sent did not pass the checks for this bridge, so it was not used. Nothing was sent. Report this to the bridge's operators.",
	ASP_LABEL_UNLISTED: (f) =>
		`${labelOr(f, (l) => `Label ${l} is`, "This label is")} not on the allow list, so the enclave will not approve a private send or withdrawal from it. Nothing was sent, and your notes stay as they are. You can still leave to Ethereum by ragequit with this label's notes.`,
	ASP_LABEL_BEHIND: (f) =>
		`The signed allow list the server sent is older than the posted one and does not include ${labelOr(f, (l) => `label ${l}`, "this label")} yet. Nothing was sent. Try again in a few minutes.`,
	ASP_LABEL_UNCHECKED: (f) =>
		`The signed allow list the server sent does not include ${labelOr(f, (l) => `label ${l}`, "this label")}, and the posted allow list could not be read to tell whether it should. Nothing was sent. Try again in a few minutes.`,
	WALLET_LABEL_REFUSED: (f) =>
		`Your wallet and this page disagree about ${labelOr(f, (l) => `label ${l}`, "one of these labels")}: the page found it on the signed allow list, your wallet did not. Nothing was sent. Try again in a few minutes; Leave to Ethereum (ragequit) still works.`,
}

/** An `AspRecordCode`'s sentence with what the page knows of the record and the label; without facts, as `messageOf`. */
export const aspRecordMessageOf = (code: AspRecordCode, facts: AspRecordFacts): string => ASP_RECORD_SENTENCES[code](facts)

const isAspRecordCode = (code: UiCode): code is AspRecordCode => Object.hasOwn(ASP_RECORD_SENTENCES, code)

/** Why the wallet built and sealed no spend: `WALLET_REFUSAL_MESSAGES`, then the build's own refusals. */
export const SPEND_REFUSAL_MESSAGES: Record<SpendWalletRefusal, string> = {
	...WALLET_REFUSAL_MESSAGES,
	SPEND_NOT_BUILT: "Your wallet could not build the enclave's request, so nothing was sent. Refresh your balances, then try again.",
	SIMULATION_FAILED: "Your wallet found that this transaction would fail, so nothing was sent. Refresh your balances, then try again.",
	SPEND_BUSY: "Your wallet is still building other requests for the enclave, so nothing was sent. Try again in a moment.",
	SPEND_ENDED:
		"While you were approving this again, your wallet's earlier approval of it ended: it was sent or is being sent, it was refused or replaced, or its time ran out. This approval sent nothing. Check your Aztec wallet's activity before you try again.",
	ASP_RECORD_STALE: ASP_RECORD_SENTENCES.ASP_RECORD_STALE({}),
	ASP_RECORD_UNFIT: ASP_RECORD_SENTENCES.ASP_RECORD_UNFIT({}),
	ASP_RECORD_UNTRUSTED: ASP_RECORD_SENTENCES.ASP_RECORD_UNTRUSTED({}),
	ASP_LABEL_UNLISTED: ASP_RECORD_SENTENCES.ASP_LABEL_UNLISTED({}),
}

const { DEPLOYMENT_MISMATCH: WALLET_DEPLOYMENT_MISMATCH, ...SPEND_REFUSED } = SPEND_REFUSAL_MESSAGES

/** Said wherever an account waits on a send that may still land: another account's payment is not held by it. */
const SWITCHING = "Switching to another account does not show that it failed: a payment from there could go out beside it."

/** `names` as a sentence lists them: "A, B and C". */
export const listed = (names: readonly string[]): string =>
	names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

/** A private withdrawal's revert, naming the withdrawals the page offers that wait on it. */
const withdrawReverted = (p: Pick<PageOffers, "unshield" | "exits">): string => {
	const waiting = [
		...(p.unshield ? ["Unshield"] : []),
		"Withdraw from a label",
		...(p.exits ? ["Withdraw to Ethereum from your public balance"] : []),
	]
	return `The withdrawal reverted, which can happen when the allow list changes before it lands. The fee was sponsored. Until its block is final or its deadline has passed, another block can still carry the same transaction: the page reads it again, and if it landed your balances show it, and so does this window while it stays open. ${listed(waiting)} ${waiting.length > 1 ? "wait" : "waits"} until then; try again after that if your balances do not show it.`
}

/** A wallet without the seal, naming the spends the page offers that need it. */
const sealMissing = (p: Pick<PageOffers, "ragequit" | "send" | "privateExits">): string => {
	const sealed = [
		...(p.ragequit ? ["leaving to Ethereum by ragequit"] : []),
		...(p.send ? ["sending privately"] : []),
		...(p.privateExits ? ["withdrawing from a label"] : []),
	]
	const need =
		sealed.length === 0
			? ""
			: ` On this page, ${listed(sealed)} ${sealed.length > 1 ? "need" : "needs"} a wallet that builds spend requests.`
	return `Your Aztec wallet can't build requests for the enclave, so nothing was sent and your notes stay in your wallet.${need}`
}

const MESSAGES: Record<UiCode, string> = {
	FORGED_SESSION: "This sign-in is no longer valid. Sign in with Ethereum again.",
	SESSION_DEPLOYMENT_MISMATCH: "This sign-in belongs to another deployment. Sign in with Ethereum again.",
	DEPLOYMENT_MISMATCH: "The bridge on chain does not match this app's deployment, and this step sent nothing. Reload the page.",
	CHAIN_MISMATCH: "Your Ethereum wallet is on another network. Switch it to this app's network, then try again.",
	RECIPIENT_INVALID: "That Aztec address cannot receive funds.",
	RECIPIENT_NOT_IN_WALLET: "That Aztec account is not in the connected wallet. Connect the wallet that holds it.",
	FEE_PATH_FAILED: "Your Aztec wallet could not prepare a fee-sponsored transaction from this account. This check sent nothing.",
	SPONSOR_SHORT: "The bridge's fee sponsor is short of funds right now. Nothing is lost; try again later.",
	PREFLIGHT_REQUIRED: "The pre-check expired; nothing was sent. Run it again.",
	SPEND_MISMATCH: "The prepared spend failed its checks, so nothing was sent.",
	SENDER_IS_OWNER: "Switch your Ethereum wallet to a separate account: sending from the pool owner's address links it to this bridge.",
	// Our own hash pending at the RPC, or mined with its event not read yet: `classify` holds both as in flight.
	IN_FLIGHT:
		"Your earlier transaction for this note is waiting to be mined, or was just mined and the page has not read its result yet. Wait for it; the page sends nothing more meanwhile.",
	UNCERTAIN: "This page could not confirm whether your wallet sent the earlier transaction for this note.",
	STALE: "The pool kept changing while proving; nothing was sent. Prove again.",
	SIMULATION_REVERTED: "The bridge would fail on Ethereum, so nothing was sent.",
	REVERTED: "The Ethereum transaction reverted; your note is unspent. Prove again to retry.",
	CONSUMED_ELSEWHERE: "This note was spent by another bridge or outside the bridge.",
	NOTE_UNREAD:
		"The pool does not show this note as unspent or as spent. An exit of it may be under way, or the last reading missed it. Check again reads the pool again; it sends nothing.",
	NOTE_NOT_FOUND: "This note is not in your pool account.",
	OPENING_MISMATCH: "The note does not match the bridge record, so nothing was claimed.",
	NOT_CLAIMABLE: "This bridge cannot be claimed.",
	EXIT_NOT_READY: "This exit is still waiting for an epoch proof.",
	COSIGNER_MISSING: "This page can't collect exits, so nothing was sent, and your exit is unchanged.",
	EXIT_WITHOUT_S1:
		"This deployment pays only exits that carry the enclave's signature, which a public balance's exit cannot, so nothing was sent and your balance is unchanged.",
	STAGE_UNSUPPORTED: "This deployment does not support that action yet.",
	TICKET_NOT_FOUND: "That exit is not on chain.",
	NO_EXACT_CHUNKS: "That amount is not a sum of whole notes. Pick one of the listed amounts.",
	RPC_FAILED: "A network request failed, and this step sent nothing. Try again.",
	RPC_INCONSISTENT: "The network gave inconsistent answers, and this step sent nothing. Wait a moment, then reload.",
	MINED_UNREAD:
		"Your transaction went through, but the page could not read its result yet. Don't send it again; refresh in a minute to see it.",
	PROVE_TIMEOUT: "Proving took too long; nothing was sent.",
	PROVE_FAILED: "The proof could not be made; nothing was sent.",
	CONTEXT_CHANGED: "Your wallet changed; nothing was sent.",
	WALLET_REJECTED: "The wallet declined; nothing was sent.",
	CLAIM_REVERTED: "The claim reverted on Aztec.",
	CLAIM_FAILED: "The claim did not go through. Try again.",
	CLAIM_ANCHOR_STALE:
		"Your Aztec wallet is behind the network, so it could not prove this claim, and nothing was sent. Let your wallet finish syncing, then claim again.",
	SIGNER_UNREACHABLE:
		"The bridge's enclave signer did not answer this page, so nothing was sent. Either it is not running, or it answers this page only at another address, such as localhost in place of 127.0.0.1. Try again in a moment, or open this page at the address its local network was started for.",
	SIGNER_CHECK_TIMED_OUT:
		"This page could not finish checking the bridge's enclave signer in time, so nothing was sent. The signer, or the Aztec or Ethereum node the check reads, is slow or not answering. Try again in a moment.",
	SIGNER_BUSY: "The bridge's enclave signer is busy or cannot reach its chain right now, so nothing was sent. Try again in a moment.",
	SIGNER_CAP_REACHED: "The signing service reported a limit for this request, so nothing was sent by this attempt. Try again in an hour.",
	SIGNER_REFUSED: "The bridge's enclave signer refused, or answered another request, so nothing was sent. Try again later.",
	SIGNER_UNPINNED: "The bridge's enclave signer was not the one this app's deployment pins, so nothing was sent.",
	SIGNER_UNTRUSTED: "The bridge's enclave signer answered with code, a build or a key this app did not trust, so nothing was sent.",
	SIGNER_KEY_PENDING: "The enclave's key is still reaching Aztec. Try again in a few minutes.",
	...SPEND_REFUSED,
	WALLET_DEPLOYMENT_MISMATCH,
	SPEND_SEAL_MISSING: sealMissing({ ragequit: true, send: true, privateExits: true }),
	SPEND_SEAL_FAILED:
		"Your Aztec wallet could not answer the request for the enclave, so nothing was sent and your notes stay in your wallet. Try again.",
	RAGEQUIT_CAP_REACHED:
		"The signing service reported a limit for this ragequit's notes, so nothing was sent by this attempt. Try again in an hour.",
	SEND_CAP_REACHED:
		"The signing service has signed as many new requests for these notes as it allows in an hour, counting sends, withdrawals and ragequits alike, so nothing was sent by this attempt. Try again in an hour.",
	EXIT_CAP_REACHED:
		"The signing service has signed as many new requests for these notes as it allows in an hour, counting sends, withdrawals and ragequits alike, so this attempt withdrew nothing. Try again in an hour.",
	SPEND_SEND_REFUSED:
		"Your wallet refused this transaction before sending it, so nothing was sent. Try again; a new attempt may use one of the enclave's limited signatures for these notes.",
	SPEND_EXIT_UNSUPPORTED:
		"This wallet doesn't send that exit on this deployment, so nothing was sent. Your protected notes go back to Ethereum by ragequit; a public balance has no way back here.",
	SPEND_WALLET_STUCK:
		"Your wallet is still held by an earlier send that never finished, so this one was not sent. Reload the wallet, then try again. The earlier send may still have reached the network.",
	SPEND_UNKNOWN:
		"Your wallet no longer holds this request: it sends a spend only for a few minutes after you approve it, so nothing was sent. Try again; your wallet will ask you to approve it again.",
	COLLECT_REFUSED:
		"The bridge's enclave signer refused to co-sign this exit, or this page could not build what the signer checks for it, so nothing was sent. Try again in a few minutes; if it fails again, this page can't collect this exit.",
	COLLECT_UNSIGNED_EXIT:
		"This exit's Aztec transaction carries no signature from the bridge's enclave, which its signer needs before it co-signs a collect, so nothing was sent. This page can't collect this exit.",
	COLLECT_NOT_FINAL:
		"Part of what the bridge's enclave signer checks for this collect is not yet in the Aztec state Ethereum has finalized, so nothing was sent. Try again in a few minutes.",
	ASP_RECORD_MISSING: ASP_RECORD_SENTENCES.ASP_RECORD_MISSING({}),
	ASP_LABEL_BEHIND: ASP_RECORD_SENTENCES.ASP_LABEL_BEHIND({}),
	ASP_LABEL_UNCHECKED: ASP_RECORD_SENTENCES.ASP_LABEL_UNCHECKED({}),
	WALLET_LABEL_REFUSED: ASP_RECORD_SENTENCES.WALLET_LABEL_REFUSED({}),
	READ_ONLY:
		"This page shows balances only, because it was built without the link to the enclave, and money sent through it could not leave to Ethereum.",
	EXITS_UNAVAILABLE:
		"Withdrawing to Ethereum, ragequit included, isn't available on this page, and nothing was sent. Your funds stay in your Aztec wallet, and this page can't move them back to Ethereum.",
	REQUESTS_UNPAYABLE:
		"Requesting a payment isn't available on this page, and nothing was sent: a request is paid from a public balance, and this page offers no way to fund one.",
	UNSIGNED_OUTPUTS:
		"On this build your Aztec wallet keeps only private notes the bridge's enclave signed for, and this send would make private notes it has not signed, which your wallet would not show. Nothing was sent, and your notes stay as they are.",
	SYNCED_BEFORE_PIN:
		"Your Aztec wallet read this token on this local network before the bridge's enclave check was set, so the page uses nothing of it, and nothing was sent. Clear this wallet's data for the local network, then connect again.",
	PIN_DIFFERS:
		"Your Aztec wallet already checks this token against another enclave than this page's, so the page uses nothing of it, and nothing was sent. Clear this wallet's data for the local network, then connect again.",
	PIN_NOT_READ_BACK:
		"The page could not confirm that your Aztec wallet kept the bridge's enclave check it set, so it uses nothing of the wallet's notes for this token, and nothing was sent. Reload the page and connect again.",
	NOT_GRANTED: "Your Aztec wallet did not allow this action. Connect again and allow it.",
	SPONSOR_EMPTY: "The fee sponsor is out of funds right now, so this was not sent. Try again later.",
	AZTEC_NOT_CONNECTED: "Connect your Aztec wallet first.",
	AMOUNT_INVALID: "Enter an amount above zero and at most the note's value.",
	NOTE_NOT_BRIDGEABLE: "Only approved notes with a value can be bridged.",
	OVER_BRIDGEABLE: "One bridge cannot carry that much now; nothing was sent. Enter at most the amount shown.",
	SELECTION_CHANGED: "The notes this bridge would spend changed since the form showed them; nothing was sent. Check the form, then send.",
	PAYEE_INVALID: "That payee cannot receive an exit: use a checksummed Ethereum address that is neither zero nor the portal.",
	SESSION_CLOSED: "Sign in with Ethereum first.",
	NO_SENDER: "Connect your Ethereum wallet first.",
	TX_REVERTED: "The transaction reverted on Aztec. Refresh your balances, then try again.",
	UNSHIELD_REVERTED:
		"The unshield reverted, which can happen when the allow list changes before it lands. The fee was sponsored. Until its block is final or its deadline has passed, another block can still carry the same transaction: the page reads it again, and if it landed your balances show it, and so does this window while it stays open. Unshield and Withdraw from a label wait until then; try again after that if your balances do not show it.",
	UNSHIELD_PUBLIC_NOTES_REVERTED:
		"The unshield of your public notes reverted. The fee was sponsored. Refresh your balances: if they do not show it, try again.",
	WITHDRAW_REVERTED: withdrawReverted({ unshield: true, exits: true }),
	PUBLIC_WITHDRAW_REVERTED:
		"The withdrawal reverted, which can happen when your public balance fell below the amount before it landed, for example after a send from another tab or device. The fee was sponsored. Until its block is final, another block can still carry the same transaction: the page reads it again, and if it landed your balances show it, and so does this window while it stays open. So that a second withdrawal from this public balance cannot pay the payee again, Withdraw to Ethereum from it waits until the page reads that transaction reverted in a finalized block, then opens by itself. If it stays closed, the network may no longer know the transaction: check your wallet's activity first, then reload.",
	PAYMENT_REVERTED:
		"The payment reverted. Until its block is finalized, another block can still carry the same transaction: the page reads it again, and if it landed this window says so while it stays open, and a notice on this account's Balances says so if you closed it. Paying waits until then, from every account on this page. The same code can never be paid twice, but a new code can, so ask for one only once Pay opens again and neither this window nor a notice on this account's Balances said that this payment landed. A reload ends that wait without reading the payment again. Its public balance can show a landed payment late.",
	TX_DROPPED: `Aztec has not included the transaction yet, and it may still be. The page will not send it again, and sending or claiming with this account waits until Refresh reads it included, or reads that its deadline passed without it. ${SWITCHING}`,
	TX_UNCONFIRMED: `Your wallet sent the transaction, but the page could not read whether it landed. The page will not send it again, and sending or claiming with this account waits until Refresh reads it included, or reads that its deadline passed without it. ${SWITCHING}`,
	TX_UNSETTLED: `Your last send from this account may still land on Aztec. Refresh on Balances checks again. The account opens once the page knows how that send ended, included or past its deadline without being included, so the same funds cannot go out twice. ${SWITCHING}`,
	TX_UNSETTLED_NO_HASH: `Your last send from this account may have gone out, and the page has no transaction to check. Sending and claiming stay closed until you reload; check your wallet's activity first, or the same funds can go out twice. ${SWITCHING}`,
	WAIT_FINALITY:
		"Send, Shield, Unshield, Withdraw from a label, Request a payment and Claim wait until the reverted transaction's block is finalized; the page then reads that transaction again and opens them by itself. If they stay closed, the network may no longer know it: check your wallet's activity first, then reload.",
	WAIT_REVERTED:
		"Unshield and Withdraw from a label wait until the reverted transaction can no longer land: until its block is finalized, or until its deadline on the chain, about 10 minutes after it reverted, has passed and the network no longer lists it as pending. They open by themselves. If they stay closed, check your wallet's activity first, then reload.",
	WAIT_LABEL_WITHDRAW:
		"A withdrawal from a label reverted and can still land, so withdrawing from here to the same address could pay it twice. Withdraw to Ethereum waits until that transaction can no longer land: until its block is finalized, or until its deadline on the chain, about 10 minutes after it reverted, has passed and the network no longer lists it as pending. It opens by itself. If it stays closed, check your wallet's activity first, then reload.",
	WAIT_PUBLIC_WITHDRAW:
		"Your last withdrawal from this public balance reverted, and another block can still carry it until its block is finalized. So that a second withdrawal from here cannot pay the payee again, Withdraw to Ethereum waits until the page reads that transaction reverted in a finalized block, then opens by itself. If it stays closed, the network may no longer know it: check your wallet's activity first, then reload.",
	WAIT_PAYMENT:
		"A payment from this page reverted, and another block can still carry it until its block is finalized. So that paying a new code cannot pay twice, Pay waits on every account until the page reads that transaction reverted in a finalized block, or landed, then opens by itself. If it stays closed, the network may no longer know it: check your wallet's activity first, then reload.",
	TX_BUSY: "Wait for your last Aztec transaction to finish.",
	CLAIM_BUSY: "Wait for your claim on Aztec to finish: the page sends one Aztec transaction at a time.",
	BRIDGE_UNAVAILABLE: "Bridging is not available in this version of the app yet. Your notes stay in the pool.",
	LIST_TIMEOUT: "The allow list took too long to download, so no label was checked. The page tries again shortly.",
	LIST_MISMATCH:
		"The allow list the server sent does not match the one on chain, so no label was checked against it. The page tries again shortly.",
	LIST_OVERSIZED:
		"The allow list the server sent is larger than any allow list can be, so it was not read. The page tries again shortly.",
	LIST_CANCELLED: "You stopped the allow-list check. Check again when you are ready.",
	LIST_UNAVAILABLE: "The allow list could not be read. The page tries again shortly.",
	LIST_LOADING: "The page is still loading the allow list, so this label is not checked yet.",
	LIST_RESETTING: "The allow list is being reset, so no label can be checked against it. Wait for its next post.",
	LIST_NOT_POSTED: "No allow list has been posted yet, so no label can be checked. Wait for its first post.",
	LABEL_ABSENT: "This label is not in the latest allow list, so nothing was sent.",
	OVER_NOTE_CAP:
		"This label's notes changed, and one transaction can no longer spend that amount, so nothing was sent. Check the amount and try again.",
	OVER_TX_LIMIT:
		"The notes in these labels changed since your review, so this transaction could go over what one transaction can carry. Nothing was sent. Review the send again.",
	LIST_STALE: "The allow list this page read is not the posted one, so nothing was sent. Try again once the page reads the posted list.",
	LIST_MOVED: "The allow list changed while your send was being proved, so nothing was sent. Try again.",
	OVER_PUBLIC_BALANCE: "Your public balance no longer covers that amount, so nothing was sent. Refresh, check the amount and try again.",
	KEYSTORE_MISMATCH: "The pool on chain reads another keystore than this app's deployment, so nothing was sent. Reload the page.",
	KEYS_REGISTERED_ELSEWHERE:
		"The pool's keystore holds other keys for this account, so this app cannot register it or read its notes. Sign in with the account you use here.",
	REGISTER_FROM_OWNER:
		"Select your signed-in account in your Ethereum wallet: the keystore registers whichever account sends, so only that one can register.",
	REGISTER_NO_ETH:
		"This account holds no ETH on this network, so it cannot pay for registering, and the page sends nothing until it does. Add ETH to it, then register.",
	SENDER_NO_ETH:
		"The sending account holds too little ETH to pay for this transaction, so your wallet or its network refused it and nothing was sent. Add ETH to it, then try again.",
	WALLET_CANNOT_SEND:
		"Your Ethereum wallet cannot send this transaction, so nothing was sent. Switch to an account in it that can send, or make another wallet your browser's Ethereum wallet and reload this page, then collect again: the money still goes to the same address. If the exit is not listed after the reload, look up its payee on Exits.",
	REGISTRATION_REPLACED:
		"Your wallet replaced the registration with another transaction, so the key this step sets is still unset. Register again when you are ready.",
	REGISTRATION_UNREAD:
		"This registration sent a call that reverted on Ethereum, or that your wallet replaced with another transaction, and the page could not then read what the keystore still needs. The transaction below mined. Check again reads Ethereum again, from its block on, and sends nothing.",
	REGISTRATION_STALLED:
		"This registration sent two calls, and the keystore still asks for another, so the page stopped before sending a third. Check again reads Ethereum again, from the last one's block on, and sends nothing.",
	CLAIMABLE_UNREAD:
		"Your bridge was sent on Ethereum, but the page could not read whether it can be claimed yet, and it sent nothing more. In a minute, Check again reads it again and sends nothing.",
	NOT_SENT:
		"Something failed before the transaction reached your wallet, so nothing was sent. Try again; if it fails the same way, reload the page.",
	PAGE_LOAD_FAILED: "A part of this page failed to load. Reload the page.",
	PROVING_FILES_FAILED:
		"The proving files did not load or did not match what this app expects, so nothing was sent. Reload the page and try again.",
	REQUEST_UNKNOWN: "If the request was just made, wait a minute and retry; otherwise ask the recipient for a new code.",
	REQUEST_STALE:
		"The deployment's approval of new labels changed while this payment was being checked, so nothing was sent. Try again; if it fails again, ask the recipient for a new code.",
	REQUEST_PAID: "This request is already paid, so nothing was sent.",
	PAYMENT_AMOUNT_INVALID: "Enter an amount above zero that your public balance covers. Nothing was sent.",
	INTAKE_PAUSED: "Shielding, payment requests and payments are paused on this deployment for now, so nothing was sent. Try again later.",
	PAYMENT_PAUSED:
		"Payments are paused on this deployment for now, so nothing was sent. Try again later; if the code still fails then, ask the recipient for a new code.",
	EVENTS_UNREADABLE:
		"Your Aztec wallet can't list request codes yet. You can still open and pay requests; their codes show here once your wallet can list them.",
	DEPOSIT_ASSET_MISMATCH:
		"The pool, its token or the bridge on chain do not match this app's deployment, so no deposit was prepared and nothing was sent. Reload the page; if this stays, the deployment needs fixing.",
	DEPOSIT_AMOUNT_INVALID: "Enter an amount above zero. Nothing was sent.",
	DEPOSIT_BELOW_MINIMUM: "That amount is below the pool's minimum deposit, so nothing was sent. Enter a larger amount.",
	DEPOSIT_ABOVE_MAXIMUM: "That amount is above this pool's maximum per deposit, so nothing was sent. Enter at most the maximum shown.",
	DEPOSIT_CHECK_FAILED: "The prepared deposit failed this page's checks, so nothing was sent. Reload the page and try again.",
	DEPOSIT_FROM_OWNER:
		"Select your signed-in account in your Ethereum wallet: the deposit spends that account's tokens, so only that account can send it.",
	DEPOSIT_STEP_REFUSED: "That is not the next step of this deposit, so nothing was sent. Start the deposit again.",
	DEPOSIT_UNCERTAIN:
		"Your wallet may have sent this step, and the page could not confirm whether it landed, so it sent nothing more. Check your wallet's activity before you start again: a deposit started while this one still lands deposits twice.",
	DEPOSIT_PENDING:
		"Your earlier deposit is still waiting to be included on Ethereum, so the page will not start another yet. Press Start again in a minute; if it stays waiting, speed it up or cancel it in your wallet, then press Start again.",
	DEPOSIT_ACCOUNT_PENDING:
		"A transaction from your account is still waiting on Ethereum and may be your earlier deposit, so the page will not start another yet. Press Start again in a minute; if it stays waiting, speed it up or cancel it in the wallet that sent it, then press Start again.",
	DEPOSIT_NOT_MINED:
		"The page could not confirm what happened to your earlier deposit: it is not in the pool, and the page has not seen a transaction from your account mined in its place. If your wallet still shows it pending, wait for it or cancel it there, then press Start again. Once your wallet shows no pending or open request for it, reload the page to start again.",
	DEPOSIT_STEP_REVERTED:
		"This step reverted on Ethereum, so the deposit stopped and nothing more was sent. Start again: the page reads your balance and allowance afresh.",
	DEPOSIT_EFFECT_FAILED:
		"This step mined, but the chain does not show what it should have done, so the deposit stopped and nothing more was sent. Start again: the page reads your balance and allowance afresh.",
	DEPOSIT_STEP_REPLACED:
		"Your wallet replaced this step with a transaction that did something else, so the deposit stopped and nothing more was sent. Start again when you are ready.",
	DEPOSIT_QUOTE_CHANGED:
		"The pool's fee or your balance changed after you reviewed this deposit, so nothing was sent. Start again to review the new amounts.",
	DEPOSIT_ALLOWANCE_CHANGED:
		"Your token allowance for the pool changed during this deposit, so it stopped before the deposit step and nothing more was sent. Start again: the page reads your balance and allowance afresh.",
	UNKNOWN: "Something went wrong, and we can't tell whether anything was sent. Reload to check.",
}

/** Every code the page can show, from the one table that must name each. */
export const UI_CODES = Object.keys(MESSAGES) as readonly UiCode[]

const KNOWN_CODES: ReadonlySet<string> = new Set(UI_CODES)

/**
 * What a page offers that some sentences name: the public balance's exit (`offersExits`), a label's private exit
 * (`offersPrivateExits`), the ragequit (`offersRagequit`), Send and Unshield from a label (`labelSpendsOf`), and opening
 * a payment request.
 */
export interface PageOffers {
	readonly exits: boolean
	readonly privateExits: boolean
	readonly ragequit: boolean
	readonly send: boolean
	readonly unshield: boolean
	readonly requests: boolean
}

/** A page that offers none of them: a sentence for it is true on any page. */
const BARE: PageOffers = { exits: false, privateExits: false, ragequit: false, send: false, unshield: false, requests: false }

/** Whether the page offers a way back to Ethereum (an exit or the ragequit), which an account hold also closes. */
const leaves = (p: PageOffers): boolean => p.exits || p.privateExits || p.ragequit

/** The codes whose sentence names an action some page refuses, each built from what the page offers. */
const PAGE_SENTENCES = {
	TX_DROPPED: (p: PageOffers) =>
		`Aztec has not included the transaction yet, and it may still be. The page will not send it again, and ${leaves(p) ? "sending, claiming or leaving to Ethereum" : "sending or claiming"} with this account waits until Refresh reads it included, or reads that its deadline passed without it. ${SWITCHING}`,
	TX_UNCONFIRMED: (p: PageOffers) =>
		`Your wallet sent the transaction, but the page could not read whether it landed. The page will not send it again, and ${leaves(p) ? "sending, claiming or leaving to Ethereum" : "sending or claiming"} with this account waits until Refresh reads it included, or reads that its deadline passed without it. ${SWITCHING}`,
	TX_UNSETTLED_NO_HASH: (p: PageOffers) =>
		`Your last send from this account may have gone out, and the page has no transaction to check. ${leaves(p) ? "Sending, claiming and leaving to Ethereum" : "Sending and claiming"} stay closed until you reload; check your wallet's activity first, or the same funds can go out twice. ${SWITCHING}`,
	EXITS_UNAVAILABLE: (p: PageOffers) => {
		if (p.privateExits)
			return `Withdrawing a public balance to Ethereum isn't available on this page, and nothing was sent. Your protected notes go back to Ethereum from their label's Withdraw${p.ragequit ? " or by ragequit" : ""}; a public balance has no way back here.`
		return p.ragequit
			? "Withdrawing to Ethereum isn't available on this page, and nothing was sent. Your protected notes go back to Ethereum by ragequit; a public balance has no way back here."
			: MESSAGES.EXITS_UNAVAILABLE
	},
	UNSHIELD_REVERTED: (p: PageOffers) =>
		p.privateExits
			? MESSAGES.UNSHIELD_REVERTED
			: "The unshield reverted, which can happen when the allow list changes before it lands. The fee was sponsored. Until its block is final or its deadline has passed, another block can still carry the same transaction: the page reads it again, and if it landed your balances show it, and so does this window while it stays open. Unshield waits until then; try again after that if your balances do not show it.",
	WAIT_FINALITY: (p: PageOffers) => {
		const waiting = [
			...(p.send ? ["Send"] : []),
			"Shield",
			...(p.unshield ? ["Unshield"] : []),
			...(p.privateExits ? ["Withdraw from a label"] : []),
			...(p.requests ? ["Request a payment"] : []),
			"Claim",
		]
		return `${listed(waiting)} wait until the reverted transaction's block is finalized; the page then reads that transaction again and opens them by itself. If they stay closed, the network may no longer know it: check your wallet's activity first, then reload.`
	},
	WAIT_REVERTED: (p: PageOffers) =>
		p.privateExits && p.unshield
			? MESSAGES.WAIT_REVERTED
			: `${p.privateExits ? "Withdraw from a label" : "Unshield"} waits until the reverted transaction can no longer land: until its block is finalized, or until its deadline on the chain, about 10 minutes after it reverted, has passed and the network no longer lists it as pending. It opens by itself. If it stays closed, check your wallet's activity first, then reload.`,
	WITHDRAW_REVERTED: withdrawReverted,
	SPEND_SEAL_MISSING: sealMissing,
	EVENTS_UNREADABLE: (p: PageOffers) =>
		p.requests
			? MESSAGES.EVENTS_UNREADABLE
			: "Your Aztec wallet can't list request codes yet. They show here once your wallet can list them.",
} satisfies Partial<Record<UiCode, (p: PageOffers) => string>>

/** A code whose sentence depends on what the page offers. */
export type PageCode = keyof typeof PAGE_SENTENCES

/** A code whose sentence is the same on every page. */
export type PlainCode = Exclude<UiCode, PageCode>

const isPageCode = (code: UiCode): code is PageCode => Object.hasOwn(PAGE_SENTENCES, code)

/** A code's sentence on a page that offers `page` (`pageOffers`): it names only actions that page offers. */
export const pageMessageOf = (code: UiCode, page: PageOffers): string => (isPageCode(code) ? PAGE_SENTENCES[code](page) : MESSAGES[code])

/** A failure's sentence on `page`, with the facts it carried where its sentence takes them (`AspRecordFacts`). */
export const failureMessageOf = (code: UiCode, page: PageOffers, facts?: AspRecordFacts): string =>
	isAspRecordCode(code) ? aspRecordMessageOf(code, facts ?? {}) : pageMessageOf(code, page)

/**
 * A plain code's sentence. It takes no `PageCode`, nor a code typed only as `UiCode`, so a sentence that
 * depends on the page always goes through `pageMessageOf`.
 */
export const messageOf = (code: PlainCode): string => MESSAGES[code]

/**
 * A code's sentence where no page is known yet, as before the deployment loads: a `PageCode`'s names no
 * action some page refuses, so it is true on any page. Where the page is known, use `pageMessageOf`.
 */
export const anyPageMessageOf = (code: UiCode): string => pageMessageOf(code, BARE)

/** Why a typed payee is refused, each with what to type instead. */
export const PAYEE_MESSAGES: Record<PayeeRefusal, string> = {
	format: "Enter an Ethereum address: 0x followed by 40 hex digits.",
	checksum: "Type the address with its exact capitals (its checksum), so a typo cannot slip through. Copy it from your wallet.",
	zero: "The zero address cannot receive an exit. Enter an address you control.",
	portal: "The portal cannot receive an exit: the funds would be stranded. Enter an address you control.",
}

export const RECIPIENT_MESSAGE = "Enter an Aztec address: 0x followed by 64 hex digits."

/** Why a pasted request code is refused, each with what to do instead. */
export const REQUEST_CODE_MESSAGES: Record<RequestCodeRefusal, string> = {
	generation:
		"That code is from generation 6 or earlier of this app, which this page cannot pay. Pay it on the page it was made on, or ask whoever sent it for a new code.",
	prefix: "That is not a request code: a code starts with ppreq2:. Paste the whole code.",
	format: "That code is incomplete or mistyped. Copy it again from whoever sent it.",
	field: "That code holds a value no request can have. Copy it again from whoever sent it.",
	token: "That code is for another token, so this page cannot pay it.",
}

/** A revert's stop once its own transaction's pick does not read open as reverted: the note's line says where it is. */
export const REVERTED_READ_SINCE = "The Ethereum transaction reverted. The note's own line says where it stands now."

/** The worst case of sending again after `UNCERTAIN`, said before the button. */
export const UNCERTAIN_WORST_CASE = "A note can be spent only once, so if both transactions go out, one fails and costs gas only."

/** Which root an internal re-proof follows, in the page's words. */
export const ROOT_NAMES: Record<StaleRootCode, string> = {
	STATE_ROOT_STALE: "pool state",
	KEYSTORE_ROOT_STALE: "keystore",
	ASP_ROOT_STALE: "allow list",
}

export const reprovingMessage = (code: StaleRootCode): string => `A root changed (${ROOT_NAMES[code]}); proving again.`

/**
 * The contract assertions a transaction can revert on after it was sent, each with the page's own
 * sentence: the token's unshield and the hub's private exit both re-check the allow list's roots in a
 * public step, and a request payment re-checks the birth intake.
 */
const REVERTS = [
	["root retired", "The allow list dropped a label, or changed twice, before the transaction landed. Check the label again, then retry."],
	["intake changed", "The deployment's approval of new labels changed before this payment landed."],
] as const

export type KnownRevert = (typeof REVERTS)[number][0]

/**
 * The page's sentence for a revert reason that names one of the listed assertions, else `null`. A
 * chain's reason is untrusted text: it is matched, never shown.
 */
export function revertCopy(reason: string | undefined): string | null {
	if (reason === undefined) return null
	return REVERTS.find(([assertion]) => reason.includes(assertion))?.[1] ?? null
}

/** Follows `cause` a few levels: wallets and viem wrap the code that matters. */
function* chain(err: unknown): Generator<Record<string, unknown>> {
	let current = err
	for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth++) {
		yield current as Record<string, unknown>
		current = (current as { cause?: unknown }).cause
	}
}

const REJECTION_WORDS = /rejected by user|user rejected|user denied|denied by user|user cancel/i

/**
 * An explicit no from the user (EIP-1193 4001, viem's rejection, the wallet's wording); never an outage.
 * Only for a failure before a send was handed over: past the handoff, wording is no proof, so
 * `isWalletRefusal` decides.
 */
export function isUserRejection(err: unknown): boolean {
	for (const e of chain(err)) {
		if (e.code === 4001 || e.name === "UserRejectedRequestError") return true
		if (typeof e.message === "string" && REJECTION_WORDS.test(e.message)) return true
	}
	return false
}

/** Whether a message in `err`'s chain matches `re`: it picks the page's sentence, never whether anything was sent. */
export function messageMatches(err: unknown, re: RegExp): boolean {
	for (const e of chain(err)) if (typeof e.message === "string" && re.test(e.message)) return true
	return false
}

/**
 * The first capture of every match of the global `re` in the messages of `err`'s chain. A wallet
 * transport's JSON envelope is one message, so a value inside it is found too.
 */
export function messageCaptures(err: unknown, re: RegExp): string[] {
	const out: string[] = []
	for (const e of chain(err))
		if (typeof e.message === "string") for (const m of e.message.matchAll(re)) if (m[1] !== undefined) out.push(m[1])
	return out
}

/** wallet-sdk 6.0.0's extension transport throws each wallet error as `new Error(JSON.stringify(error))`. */
function sdkEnvelope(message: unknown): Record<string, unknown> | null {
	if (typeof message !== "string" || !message.startsWith("{")) return null
	try {
		const parsed: unknown = JSON.parse(message)
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null
	} catch {
		return null
	}
}

/**
 * The refusals the page trusts once a send was handed to the wallet, where any other failure may hide
 * a broadcast. Each is a typed signal or a tested wallet's exact error, read on the thrown error itself,
 * never a phrase inside a message. The kit's test wallet has no decline, so it has no entry: an injected
 * failure there holds like any other.
 */
export const REFUSAL_SHAPES: readonly { readonly wallet: string; matches(e: Record<string, unknown>): boolean }[] = [
	{ wallet: "EIP-1193 provider (4001)", matches: (e) => e.code === 4001 },
	{ wallet: "viem", matches: (e) => e.name === "UserRejectedRequestError" },
	{
		// Measured on wallet v1.3.0's Reject; its other 4001s (a cancelled job) are not shown to send nothing.
		// Fields the wallet adds are ignored, so a new one does not turn every decline into a hold.
		wallet: "wallet-sdk 6.0.0 extension (released wallet)",
		matches: (e) => {
			const env = sdkEnvelope(e.message)
			const data = env?.data
			if (env?.code !== 4001 || env.message !== "User rejected" || typeof data !== "object" || data === null) return false
			const d = data as Record<string, unknown>
			return d.walletErrorCode === "USER_REJECTED" && typeof d.walletTraceId === "string"
		},
	},
]

/**
 * The token's label check failing in the wallet's execution of a checked spend, per tested wallet, read
 * on the thrown error itself. The check runs only in the spend's private execution, and a transaction
 * exists only once that execution is proved, so this failure sent nothing. The released wallet (1.3.0)
 * answers it with the opaque -32603 every internal failure of its send shares, so it has no entry: its
 * failure holds like any other. A shape counts only from the kind of wallet it was measured on; the same
 * text from another kind holds too.
 */
export const NOT_MEMBER_SHAPES: readonly {
	readonly wallet: string
	readonly kind: WalletKind
	matches(e: Record<string, unknown>): boolean
}[] = [
	{
		// The iframe handler answers with the failure's message, and the provider throws `new Error(JSON.stringify(it))`.
		// Measured: the PXE's assertion, then the context its operation queue appends, led by the transaction request.
		wallet: "wallet-sdk 6.0.0 iframe transport (the kit's test wallet)",
		kind: "web",
		matches: (e) => {
			const message = jsonString(e.message)
			return message !== null && PXE_NOT_MEMBER.test(message)
		},
	},
]

const PXE_NOT_MEMBER =
	/^Assertion failed: NotMember 'assert\(computed == root, "NotMember"\)'\nContext:\nTxExecutionRequest\(0x[0-9a-f]{64} called 0x[0-9a-f]{8}\)(\n[^\n]*)*$/

/** The string a JSON string literal encodes, else `null`. */
export function jsonString(text: unknown): string | null {
	if (typeof text !== "string" || !text.startsWith('"')) return null
	try {
		const parsed: unknown = JSON.parse(text)
		return typeof parsed === "string" ? parsed : null
	} catch {
		return null
	}
}

/**
 * Whether `err`, from a wallet of `kind`, is one of `NOT_MEMBER_SHAPES` measured on that kind: past the
 * handoff, the only failure besides a refusal that proves nothing was sent.
 */
export function isNotMember(err: unknown, kind: WalletKind): boolean {
	if (typeof err !== "object" || err === null) return false
	const e = err as Record<string, unknown>
	return NOT_MEMBER_SHAPES.some((s) => s.kind === kind && s.matches(e))
}

/**
 * A failure past the handoff that the page proved sent nothing, so the attempt reads as one refused
 * before it. `failure` is what the attempt ended on, and what the page names.
 */
export class NothingSent extends Error {
	constructor(readonly failure: unknown) {
		super("nothing was sent")
		this.name = "NothingSent"
	}
}

/** Whether `err` is a refusal past the handoff: one of `REFUSAL_SHAPES`, else the send may have gone out. */
export function isWalletRefusal(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false
	const e = err as Record<string, unknown>
	return REFUSAL_SHAPES.some((s) => s.matches(e))
}

/** The EIP-1193 provider code in `err`'s chain: 4001, 4100, 4200, 4900 or 4901. */
export function providerCode(err: unknown): 4001 | 4100 | 4200 | 4900 | 4901 | null {
	for (const e of chain(err)) {
		const c = e.code
		if (c === 4001 || c === 4100 || c === 4200 || c === 4900 || c === 4901) return c
	}
	return null
}

/** Whether `err`'s chain carries the wallet code `code`, also where MetaMask Mobile nests it under -32603 as `data.originalError`. */
export function hasWalletCode(err: unknown, code: number): boolean {
	for (const e of chain(err)) {
		if (e.code === code) return true
		const original = (e.data as { originalError?: { code?: unknown } } | undefined)?.originalError
		if (original?.code === code) return true
	}
	return false
}

/** A code from the closed set, read structurally so a stack adapter's real error class passes too. */
export function codeOf(err: unknown): UiCode | null {
	if (typeof err !== "object" || err === null) return null
	const code = (err as { code?: unknown }).code
	return typeof code === "string" && KNOWN_CODES.has(code) ? (code as UiCode) : null
}

/** A coded failure shaped like bridge-core's `BridgeClientError` (no `cause`, no lower message); fixtures throw it. */
export class BridgeFailure extends Error {
	readonly stale?: StaleRootCode | null
	readonly l1TxHash?: `0x${string}`
	/** On a claim's `NOT_CLAIMABLE`: the record ids the chain read as claimed. */
	readonly claimed?: readonly string[]
	/** On an `AspRecordCode`: what the page knew of the record when it refused it. */
	readonly facts?: AspRecordFacts
	constructor(
		readonly code: UiCode,
		extra: { stale?: StaleRootCode | null; l1TxHash?: `0x${string}`; claimed?: readonly string[]; facts?: AspRecordFacts } = {},
	) {
		super(code)
		this.name = "BridgeFailure"
		if (extra.stale !== undefined) this.stale = extra.stale
		if (extra.l1TxHash !== undefined) this.l1TxHash = extra.l1TxHash
		if (extra.claimed !== undefined) this.claimed = extra.claimed
		if (extra.facts !== undefined) this.facts = extra.facts
	}
}

/** The facts a failure carries for its sentence, if any (`BridgeFailure.facts`). */
export const factsOf = (err: unknown): AspRecordFacts | undefined => (err instanceof BridgeFailure ? err.facts : undefined)

/** The record ids a claim's `NOT_CLAIMABLE` names as read claimed; empty for any other error. */
export function claimedOf(err: unknown): ReadonlySet<string> {
	if (codeOf(err) !== "NOT_CLAIMABLE") return new Set()
	const ids = (err as { claimed?: unknown }).claimed
	return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [])
}

/**
 * A request-status poll that stopped at its page limit without reading past the finalized blocks it had already
 * read. It reads unknown like any failed status read, with the same code and copy, and the next poll tries again.
 */
export class StatusLimitReached extends BridgeFailure {
	constructor() {
		super("RPC_INCONSISTENT")
		this.name = "StatusLimitReached"
	}
}

/** Why a label could not be checked; `retryInMs` is how long a manual Check again must wait. */
export class AllowListError extends Error {
	constructor(
		readonly code: AllowListCode,
		readonly retryInMs = 0,
	) {
		super(code)
		this.name = "AllowListError"
	}
}

/** An EIP-1193 provider error. */
export class ProviderError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: { reason: string },
	) {
		super(message)
		this.name = "ProviderRpcError"
	}
}
