/**
 * The ports the screens and the bridge driver use. Fixtures and stack adapters both implement them,
 * and `#data` picks one at build time. The packages' contract types come from `./stack-types`; the
 * shapes for the wallet, the token calls and time are the app's own.
 */
import type { Address, Hash, Hex, TypedDataDefinition } from "viem"
import type {
	LabelCheck,
	AspRecordTrust,
	AztecAddress,
	BridgeRecordView,
	ExitStatus,
	ExitTicket,
	PoolNoteView,
	RecoveredView,
	LabelPath,
	RegistrationCall,
	RegistrationStep,
	RootRecord,
	SettleOutcome,
	SettlePlan,
	SignedAspRecordV1,
	StaleRootCode,
} from "./stack-types"
import type { CheckedHubPolicy } from "./capabilities"
import type { PagesRead } from "./paging"
import type { AllowListCode, UiCode } from "./errors"
import type { ReceiptId } from "./receipt"
import type { OpenedRequest, RequestCode } from "./request-code"
import type { LabelSend } from "./send-plan"
import type { AztecConnection, ConfirmEmoji, WalletOption } from "./wallet/types"

/**
 * An Aztec send as the chain reports it. `reason` is untrusted text; `block` is the block a reverted
 * send landed in, which the finality wait compares with the node's finalized block, and `blockHash`
 * names that block when the node gave it.
 */
/**
 * `unconfirmed`: the wallet returned the hash, but its outcome could not be read. `expiresAt`: the deadline in the
 * transaction's own data, read from the node's pool under a hash recomputed from that data; absent when unread.
 */
export type Sent = (
	| { txHash: Hex; status: "success" | "dropped"; reason?: string }
	/** The wallet may have sent it and the page could not read whether it landed; no `txHash` when the wallet's send threw. */
	| { txHash?: Hex; status: "unconfirmed" }
	| { txHash: Hex; status: "reverted"; block: number; blockHash?: Hex; reason?: string }
) & { expiresAt?: bigint }

/**
 * What one bridge spend is bound to, frozen at Submit. `assertCurrent` compares it with the live
 * context before every step that cannot be undone.
 */
export type Attempt = Readonly<{
	/** From the driver's run counter: a later Submit has a larger one. */
	seq: number
	owner: Address
	sender: Address
	/** Whether the page chose the local demo's dev account as the sender; only such an attempt sends through it. */
	demo: boolean
	recipient: AztecAddress
	deployment: string
	chainId: number
	/** The Aztec connection's epoch at Submit. */
	epoch: number
	/** The spent note's commitment. */
	note: bigint
	amount: bigint
}>

export interface L1Port {
	/** The wallet's selected account first; none until the wallet shares one with this origin. */
	accounts(): Promise<Address[]>
	/**
	 * Asks the wallet to share its accounts with this origin (`eth_requestAccounts`), which may prompt
	 * the user; only on a user's click. @throws `NO_SENDER` with no wallet, the wallet's 4001 on a no.
	 */
	requestAccounts(): Promise<Address[]>
	/** Whether the page found an Ethereum wallet at all; one with no shared account can still be asked. */
	readonly hasWallet: boolean
	chainId(): Promise<number>
	signTypedData(owner: Address, td: TypedDataDefinition): Promise<Hex>
	onAccountsChanged(f: (accounts: Address[]) => void): () => void
	onChainChanged(f: (chainId: number) => void): () => void
	/**
	 * Asks the wallet to switch to the target's chain, first adding it when the wallet does not know it
	 * and the target's RPC is one a wallet may keep; only on a user's click. The answer says nothing
	 * about the wallet's chain, which only `onChainChanged` reports. `declined` on the user's no,
	 * `manual` when the wallet cannot be asked here. @throws `NO_SENDER` with no wallet.
	 */
	switchChain(): Promise<"asked" | "declined" | "manual">
	/** A local-stack build's dev account, which a bridge may send from with no wallet once `ready` resolves. */
	readonly demo?: { readonly address: Address; ready(): Promise<void> }
}

export interface WalletPort {
	/**
	 * Streams wallets as they answer, after checking that the node serves the target's chain.
	 * Resolves when discovery ends or `signal` aborts.
	 *
	 * @throws ConnectError `node-unreachable` or `chain-mismatch` before any wallet is probed.
	 */
	discover(onOption: (option: WalletOption) => void, signal: AbortSignal): Promise<void>
	/**
	 * Secure channel, emoji confirmation, then the stage's capability request. A newer `connect`, a
	 * `disconnect` or a remote disconnect while this one waits makes it reject with `superseded` and
	 * undo its own channel.
	 */
	connect(option: WalletOption, confirm: ConfirmEmoji): Promise<AztecConnection>
	disconnect(): Promise<void>
	/**
	 * Called once per remote disconnect of the current connection, live or still being granted, after its
	 * epoch is superseded; a replaced connect's channel tells no one.
	 */
	onDisconnect(f: () => void): () => void
}

/** Which sign-in signature a prompt asks for: the pool's own, then the one that roots the bridge's keys. */
export type SignStep = "pool" | "bridge"

export interface SessionPort {
	/**
	 * Asks `sign` for the pool's sign-in signature, checks it, then asks for the bridge-keys signature; both stay
	 * inside the session. A signature the pool's check refuses is never followed by the second prompt.
	 */
	open(a: { owner: Address; sign(td: TypedDataDefinition, step: SignStep): Promise<Hex> }): Promise<Session>
	/**
	 * Deletes every bridge record this device keeps, and the seed and anchor kept for each claim that did not land. A
	 * bridge already mined stays recoverable from the bridge-keys signature and the chain (`recover`); an unmined one is forgotten,
	 * so its note bridges again with no override.
	 */
	forget(): Promise<void>
}

declare const provedBrand: unique symbol
/** A proof the session made; only its display fields are readable. */
export type Proved = {
	readonly [provedBrand]: true
	readonly note: bigint
	readonly label: bigint
	readonly amount: bigint
	readonly change: bigint
}

export interface SubmitHooks {
	/** An internal re-proof started because `code`'s root moved. */
	reproving(code: StaleRootCode): void
	/** Runs right before the wallet is asked to send or sign; when it throws, nothing is sent. */
	handoff(): void
	/** The wallet returned the transaction's hash; the receipt is still to come. */
	sent(txHash: Hash): void
}

/** What one Aztec send is bound to, from the moment the user asked for it. */
export interface AztecSendHooks {
	/** The Aztec connection the send is bound to: it goes out through that connection's wallet or not at all. */
	readonly epoch: number
	/** Runs after the send is built and right before the Aztec wallet is asked to send; when it throws, nothing is sent. */
	handoff(): void
	/** Runs once the wallet returns the transaction's hash: approved, proved and sent, not yet in a block. */
	sent?(): void
	/** Aborts once the page stops the attempt: a wait before the handoff then ends, sending nothing. */
	readonly signal?: AbortSignal
	/** Runs with `true` while a checked spend waits for the page's next allow-list load, and with `false` once it goes on. */
	waiting?(listLoad: boolean): void
}

export type ClaimHooks = AztecSendHooks

/**
 * The hooks of a send the wallet builds and seals: `live` is false once the page has dropped the intent the attempt
 * began under (a form edit, an account change, a disconnect), from the Confirm on; an attempt that reads it false sends
 * nothing.
 */
export interface IntentHooks extends AztecSendHooks {
	live(): boolean
}

export type RagequitHooks = IntentHooks

/** What one batch send says of one of its notes once a transaction may be out. */
export type BatchOutcome =
	| { note: bigint; outcome: "bridged"; record: BridgeRecordView }
	| {
			note: bigint
			/** `open`: the batch reverted and the note is unspent; `uncertain`: a send may still land; `consumed`: spent elsewhere. */
			outcome: "open" | "uncertain" | "consumed"
			code: UiCode
			/** The journal's record of the note, when the session could read one. */
			record?: BridgeRecordView
			l1TxHash?: Hash
			stale?: StaleRootCode | null
			/** Untrusted text from the chain: a decoded revert's name. */
			reason?: string
	  }

export interface BatchLimits {
	/** The pool asset the deployment bridges. */
	asset: Address
	/** Notes one send may carry: 1 where Multicall3's pinned code is missing. */
	maxBatch: number
}

/**
 * What a claim's caller showed before the wallet asks: the recipient it sends from, and each record's amount and
 * receipt (`undefined` for none), as `waitClaimable` reads it.
 */
export interface ClaimChecked {
	readonly from: AztecAddress
	readonly amounts: readonly bigint[]
	readonly receipts: readonly (ReceiptId | undefined)[]
}

/** Several notes in one Ethereum transaction, and their claims in one Aztec transaction. */
export interface BatchPort {
	limits(): Promise<BatchLimits>
	/**
	 * Sends 2 to `maxBatch` proofs, each only under the attempt it was made for, from one sender to one
	 * recipient, in one transaction. Throws only while nothing can be out: a refusal, a root that stayed
	 * stale, or the wallet's no, which restores every record (one whose restore failed stays hashless).
	 * Once a transaction may be out, resolves with one outcome per proof, in order.
	 */
	submit(ps: readonly Proved[], attempts: readonly Attempt[], on: SubmitHooks): Promise<readonly BatchOutcome[]>
	/**
	 * Claims 1 to `CLAIMS_PER_TX` records of one recipient, `checked.from`, in one sponsored
	 * transaction sent from it. `checked` is what the caller showed: the recipient and each id's amount and
	 * receipt, in order, which no receipt this port read since may replace; each must still read unclaimed.
	 * @throws RangeError for a count outside that or a second recipient, and `NOT_CLAIMABLE` for a record
	 *   claimed already, not found, or not to `from` at its checked amount, all before the handoff
	 */
	claim(ids: readonly string[], on: ClaimHooks, checked: ClaimChecked): Promise<Sent>
}

/** What a deposit of `value` costs now, as read from the chain. */
export interface DepositQuote {
	readonly value: bigint
	/** The entrypoint's vetting fee, rounded down as it computes it. */
	readonly fee: bigint
	/** `value + fee`: what the entrypoint pulls from the owner. */
	readonly debit: bigint
	/** The owner's balance of the token. */
	readonly balance: bigint
	/** What a mint adds first: `debit - balance` when the balance falls short, else 0. */
	readonly shortfall: bigint
}

/** One wallet prompt of a deposit. Its id is bound to its intent and its place in it. */
export interface DepositStep {
	readonly id: string
	readonly kind: "mint" | "approve" | "deposit"
	/** What it mints or approves; a deposit's value. */
	readonly amount: bigint
}

/** A proved deposit and the steps that land it, in order. */
export interface DepositIntent {
	readonly id: string
	readonly value: bigint
	readonly fee: bigint
	readonly debit: bigint
	readonly steps: readonly DepositStep[]
}

/**
 * How one step ended once its transaction may be out; anything but `done` ends the intent. `failed`: it
 * reverted, or mined (as itself or a replacement) without the effect the step exists for; `uncertain`: no
 * receipt within the wait, or a send that failed past the handoff.
 */
export type DepositStepOutcome =
	| { status: "done"; txHash: Hash }
	| { status: "failed"; code: UiCode; txHash: Hash }
	| { status: "uncertain"; txHash?: Hash }

/**
 * What Start again reads of a deposit whose own transaction it cannot read; see {@link DepositPort.seek}. `unmined`:
 * not in the pool and nothing from the owner waiting, but the owner's mined count has not passed the nonce the
 * page read for the deposit.
 */
export type DepositSeen = "landed" | "waiting" | "absent" | "unmined"

/** A test-token deposit to the owner's own note. Opaque: every call it sends is built and kept inside. */
export interface DepositPort {
	/** The pool asset it mints and deposits. */
	readonly token: Address
	/** The most one deposit carries, in base units; `null` where nothing caps it. */
	readonly maxValue: bigint | null
	/**
	 * Where a test list approves others' deposits only up to its caps, counted from the pool's start: the most their
	 * approved values sum to, in base units, and the most of them it approves. Past either a deposit still lands and is
	 * never approved; how much of each is left is the list's own count, which the page cannot read. `null` elsewhere.
	 */
	readonly listCaps: { readonly valueCap: bigint; readonly labelCap: number } | null
	/**
	 * What a deposit of `value` costs, sending nothing.
	 * @throws before any read, `DEPOSIT_AMOUNT_INVALID` for anything but a positive bigint and `DEPOSIT_ABOVE_MAXIMUM`
	 *   past `maxValue`; then `DEPOSIT_ASSET_MISMATCH` when the session's pool asset, the entrypoint's vault or asset
	 *   config, or the portal's underlying disagrees with this deployment, and `DEPOSIT_BELOW_MINIMUM` under the
	 *   entrypoint's minimum
	 */
	quote(value: bigint): Promise<DepositQuote>
	/**
	 * Runs `quote`'s checks, proves the deposit and lists its steps: a mint of exactly the shortfall when the
	 * balance read after proving falls short, the approvals the allowance needs, then the deposit. Asks no wallet.
	 * @throws as `quote`, then `DEPOSIT_CHECK_FAILED` or `PROVING_FILES_FAILED`
	 */
	prepare(value: bigint): Promise<DepositIntent>
	/**
	 * Sends step `stepId` from the owner through the guarded wallet, which runs `handoff` right before the wallet
	 * is asked, waits for its receipt and checks its effect on chain. Throws only while nothing can be out, and the
	 * intent then ends, except on `DEPOSIT_STEP_REFUSED`.
	 * @throws `DEPOSIT_STEP_REFUSED`, leaving every intent as it was, unless `intentId` is an open intent of this port
	 *   with no step running and `stepId` is its next unfinished step
	 */
	run(intentId: string, stepId: string, handoff: () => void): Promise<DepositStepOutcome>
	/**
	 * Whether intent `intentId`'s deposit is in the pool: its note's commitment, read in the vault at the block of
	 * `minedIn`'s receipt, a transaction the caller already read in a block. Sends nothing.
	 * @throws `DEPOSIT_STEP_REFUSED` for an intent this port never prepared, `SESSION_CLOSED` once the session ends,
	 * and the read endpoint's failure, a node without `minedIn`'s receipt or its canonical block included
	 */
	landed(intentId: string, minedIn: Hash): Promise<boolean>
	/**
	 * Intent `intentId`'s deposit where its own transaction cannot be read: `landed` when its note's commitment is in
	 * the vault, else `waiting` when the read endpoint holds a transaction from the owner that is not mined, else
	 * `absent` once the owner's mined count passes the nonce the page read for the deposit (below), so a mined
	 * transaction has used it, else `unmined`. The vault and the owner's mined count are read at one head block, by
	 * hash and only while canonical, and `absent` stands only if that block is still the head after the pending count;
	 * else it is read again at the new head, once. "Waiting" is what the read endpoint holds: one that has not received
	 * the transaction, answers "pending" as "latest", holds it behind a gap in the owner's nonces, or answers from a node
	 * that has not seen a block that changed the answer shows none. The nonce is the larger of the endpoint's mined and
	 * pending counts before the handoff, raised to the mined count once the wallet answers; a transaction from the owner
	 * that the endpoint had not seen at the read before the handoff, or that was still pending when the wallet answered,
	 * makes the deposit take a later one, and then a mined transaction can
	 * read `absent` while the deposit can still land. Sends nothing.
	 * @throws as `landed`, a node without that block included, and `RPC_FAILED` for a pending count below the mined
	 * one, which only a node behind that block answers, or, where the vault still lacks the deposit, no transaction
	 * waits and the deposit's nonce is used, a head that moved to a lower block, or moved again after the second read
	 */
	seek(intentId: string): Promise<DepositSeen>
}

/** Opaque: the bridge session, the signature and every proof stay inside the implementation. */
export interface Session {
	readonly owner: Address
	notes(): Promise<PoolNoteView[]>
	/** The nullifier spending `commitment` would publish (the pool client's `nullifierOf`); ties a record to its note. */
	nullifierOf(commitment: bigint): Promise<bigint>
	/** Binds the client to `recipient` in connection `epoch`'s wallet for 10 minutes; one send consumes it. */
	preflight(recipient: AztecAddress, epoch: number): Promise<void>
	/** Derives what the first proof needs once, so Submit does not wait on it. */
	warmUp(): Promise<void>
	prove(a: Attempt): Promise<Proved>
	/** Ends an unsettled `prove` (it rejects) and readies a fresh prover; nothing is reopened. */
	cancelProve(): void
	/**
	 * Re-proves at most twice inside, each re-proof under the same deadline as `prove`. An earlier
	 * attempt of the note decides first: `IN_FLIGHT` while its transaction is pending at the RPC, and
	 * `UNCERTAIN` while it has no hash or one the RPC does not know, unless `acceptUncertain`, which every
	 * later submit needs again until the chain shows the bridge. A wallet refusal before broadcast (4001)
	 * leaves the journal as it was. @throws BridgeClientError; `MINED_UNREAD` with `l1TxHash` once a
	 * transaction of the note went through but its record could not be read
	 */
	submit(p: Proved, a: Attempt, on: SubmitHooks, o?: { acceptUncertain?: true }): Promise<BridgeRecordView>
	/**
	 * Waits on the receipt `record` shows, even when a read since answered another under its id (a node behind, a
	 * reorganisation); for a record shown without one, on the journal's, read now.
	 * @throws `NOT_CLAIMABLE` when there is none
	 */
	waitClaimable(record: Pick<BridgeRecordView, "id" | "receipt">, signal: AbortSignal): Promise<void>
	/**
	 * Sends from the record's recipient, which must be `checked.from` with the receipt at `checked.amounts[0]`:
	 * what the caller showed, which no receipt this session read since may replace.
	 * @throws `NOT_CLAIMABLE` before the handoff otherwise
	 */
	claim(id: string, on: ClaimHooks, checked: ClaimChecked): Promise<Sent>
	/** This device's journal, unmined records included. */
	records(): Promise<BridgeRecordView[]>
	/** Unclaimed bridges to `recipient`, with the same ids as `records()` and the step `records()` gives the same bridge. */
	recover(recipient: AztecAddress): Promise<RecoveredView[]>
	/** What the Ethereum RPC knows of a journal record's hash. */
	l1TxState(hash: Hash): Promise<L1TxState>
	/**
	 * `registered`, or the owner's next keystore call, read at the head or at block `after` if that is newer, and never
	 * below a block a registration call the owner sent from this page mined at, so no read answers from before that call.
	 * @throws BridgeFailure `KEYSTORE_MISMATCH`, `KEYS_REGISTERED_ELSEWHERE`
	 */
	registrationStep(after?: bigint): Promise<RegistrationStep>
	/**
	 * The owner's ETH in wei from the page's Ethereum read endpoint and the block it was read `at`: the endpoint's
	 * head, or `after` when that is later, so a lagging backend cannot answer from before a block the caller holds.
	 * Sends nothing.
	 */
	ethBalance(after?: bigint): Promise<{ wei: bigint; at: bigint }>
	/**
	 * Sends `call` from the owner through the injected wallet, pinned to the owner and the deployment's chain
	 * behind the guard, which runs `handoff` right before the wallet is asked. Resolves with the wallet's hash.
	 * @throws BridgeFailure `REGISTER_FROM_OWNER` when `call` is not the owner's, before anything is asked;
	 *   `CHAIN_MISMATCH` when the wallet is on another chain, before the handoff
	 */
	sendRegistration(call: RegistrationCall, handoff: () => void): Promise<Hash>
	/**
	 * The receipt within the deployment's receipt wait, `null` when none came in time, or when it is not of a hash
	 * `sendRegistration` returned for the owner, from the owner. `hash` is the transaction that mined: another than the
	 * one asked for when the wallet replaced it. Its block becomes the owner's floor for `registrationStep`.
	 */
	registrationReceipt(hash: Hash): Promise<{ status: "success" | "reverted"; blockNumber: bigint; hash: Hash } | null>
	/** Absent where the session sends one note at a time. */
	readonly batch?: BatchPort
	/** Absent where the build offers no deposit. */
	readonly deposit?: DepositPort
	close(): void
}

/**
 * `mined` and `reverted`: the receipt's status; `pending`: in the RPC's pool, not mined; `unknown`: the
 * RPC has no such transaction (never sent, or dropped).
 */
export type L1TxState = "pending" | "mined" | "reverted" | "unknown"

export interface LabelBalance {
	label: bigint
	balance: bigint
}

/** `complete` is false when the account holds more labels than the read reached: `rows` is then a prefix. */
export type LabelBalances = { rows: LabelBalance[]; complete: boolean }

/** Every send names its account and pays with SponsoredFPC, all through the wallet. */
export interface AztecPort {
	/** The first `read.batches` × 1,024 labels, in the token's first-seen order. */
	balancesByLabel(owner: AztecAddress, read?: PagesRead): Promise<LabelBalances>
	/** Note values, largest first. */
	notesByLabel(owner: AztecAddress, label: bigint): Promise<bigint[]>
	publicBalance(owner: AztecAddress): Promise<bigint>
	/**
	 * A checked spend: its label path comes from the allow list right before it is sent.
	 * @throws `OVER_NOTE_CAP` before the handoff when one transaction cannot spend `amount` from the
	 *   label's notes as read after that check (`spendCap`)
	 */
	transferPrivate(from: AztecAddress, a: { to: AztecAddress; amount: bigint; label: bigint }, on: IntentHooks): Promise<Sent>
	/**
	 * Checked spends from up to `MAX_LABELS_PER_TX` labels to one recipient, in one transaction and one call: every
	 * label's path comes from one record, and each label pays once. The call is `transfer_private_pair` when
	 * `sendsAsPair` holds for the labels' notes read after the check, else `transfer_private_labels`; where claims
	 * publish an S1 the wallet builds and seals it instead, `transfer_private` for one row and `transfer_private_labels`
	 * for several, under the ASP's signed record (`#screened-s1`).
	 * @throws before anything is read, RangeError when `sends` holds none or more than `MAX_LABELS_PER_TX`, a label
	 *   twice, or an amount outside 1 to 2^128 - 1, and `RECIPIENT_INVALID` for a recipient off the curve; before the
	 *   handoff, from each label's notes read after the check, `OVER_NOTE_CAP` when a label cannot pay its part, then
	 *   `OVER_TX_LIMIT` when the parts break the nullifier rule (`fitsOneTx`); otherwise as `transferPrivate`
	 */
	transferBatch(from: AztecAddress, a: { to: AztecAddress; sends: readonly LabelSend[] }, on: IntentHooks): Promise<Sent>
	/** A checked spend, as `transferPrivate`. */
	unshield(from: AztecAddress, a: { amount: bigint; label: bigint }, on: AztecSendHooks): Promise<Sent>
	/**
	 * `unshield` from up to `MAX_EXIT_LABELS_PER_TX` labels in one transaction, behind one sponsored payment, in the
	 * calls `inPairs` groups (two labels to an `unshield_pair`, any other to `unshield`), every label's path from one
	 * record, and each label paying once. Each call credits its parts' total to the public balance, under `from`.
	 * @throws before anything is read, RangeError as `checkedBatch` with that bound; before the handoff, from each
	 *   label's notes read after the check, `OVER_NOTE_CAP` when a label cannot pay its part; otherwise as `unshield`
	 */
	unshieldBatch(from: AztecAddress, a: { sends: readonly LabelSend[] }, on: AztecSendHooks): Promise<Sent>
	/**
	 * Public balance into a public note for `to` under a fresh birth label (`publicNotesByLabel`); it spends no label,
	 * so no path is read. The label, the public debit and the announcement name `from`; only the note goes to `to`.
	 * @throws before the handoff, `RECIPIENT_INVALID` for a `to` off the curve, `OVER_PUBLIC_BALANCE`
	 *   when the public balance, read again, is below `amount`, and `INTAKE_PAUSED` when the registry's
	 *   birth intake reads zero
	 */
	shield(from: AztecAddress, a: { to: AztecAddress; amount: bigint }, on: AztecSendHooks): Promise<Sent>
	/**
	 * Re-derives the one exact chunk (at most 8 largest notes) equal to `amount` from the notes as they
	 * are right before sending, else refuses with `NO_EXACT_CHUNKS`.
	 */
	ragequit(from: AztecAddress, a: { payee: Address; label: bigint; amount: bigint }, on: RagequitHooks): Promise<Sent>
	/**
	 * The hub's `exit_public` of `amount` of the public balance to `payee`.
	 * @throws `OVER_PUBLIC_BALANCE` before the handoff when the public balance, read again, is below `amount`
	 */
	exitPublic(from: AztecAddress, a: { payee: Address; amount: bigint }, on: AztecSendHooks): Promise<Sent>
	/**
	 * The hub's `exit_private` of `amount` of the label to `payee`, a checked spend whose public calls
	 * name no Aztec account. Reverts whole if the registry dropped the root before its public step. Where claims
	 * publish an S1, the wallet seals it under the ASP's signed record and its S1 names the exit (`#screened-exit-s1`).
	 * @throws `OVER_NOTE_CAP` before the handoff when the label's 8 largest notes, read again, cannot cover `amount`
	 */
	exitPrivate(from: AztecAddress, a: { payee: Address; amount: bigint; label: bigint }, on: IntentHooks): Promise<Sent>
	/**
	 * `exitPrivate` from up to `MAX_EXIT_LABELS_PER_TX` labels to one payee in one transaction, behind one sponsored
	 * payment, in the calls `inPairs` groups (two labels to an `exit_private_pair`, any other to `exit_private`), every
	 * label's path from one record, and each label paying once. Each call publishes one ticket, for its parts' total.
	 * The whole transaction reverts if the registry dropped the root before its public steps. Where the wallet seals it,
	 * at most `MAX_SEALED_EXIT_LABELS` labels, as one call.
	 * @throws before anything is read, RangeError as `checkedBatch` with that bound, and where the wallet seals it for
	 *   parts that total 2^128 or more; before the handoff, from each label's notes read after the check,
	 *   `OVER_NOTE_CAP` when a label cannot pay its part; otherwise as `exitPrivate`
	 */
	exitPrivateBatch(from: AztecAddress, a: { payee: Address; sends: readonly LabelSend[] }, on: IntentHooks): Promise<Sent>
	/**
	 * Opens a payment request to `from` under a fresh birth label. The send's answer carries only its hash:
	 * the code comes back to `from`'s wallet as a private event, which `requestCodes` reads.
	 * @throws `INTAKE_PAUSED` before the handoff when the registry's birth intake reads zero
	 */
	openRequest(from: AztecAddress, on: AztecSendHooks): Promise<Sent>
	/**
	 * Pays `amount` of `from`'s public balance into the request `code` names; `from` and the amount are public.
	 * @throws before the handoff, RangeError for a code part outside the field, which a parsed code never
	 *   has, `PAYMENT_AMOUNT_INVALID` for an amount outside 1 to 2^128 - 1,
	 *   `OVER_PUBLIC_BALANCE` when the public balance, read again, is below `amount`, `REQUEST_PAID` when
	 *   the chain already shows its payment, `PAYMENT_PAUSED` when the registry's birth intake reads zero
	 *   (read first, or met in the dry run), `REQUEST_STALE` when the dry run's public step finds the intake
	 *   changed since its anchor and not read as zero now, and `REQUEST_UNKNOWN` when the token's dry run finds no
	 *   opening of it under the intake at its anchor: not landed yet, mistyped, or sealed to an earlier intake
	 */
	payRequest(from: AztecAddress, a: { code: RequestCode; amount: bigint }, on: AztecSendHooks): Promise<Sent>
	/**
	 * Every request whose code `owner`'s wallet holds, each with the send that opened it; entries the wallet
	 * answers malformed are dropped.
	 * @throws `EVENTS_UNREADABLE` when the wallet answers in a shape aztec.js refuses
	 */
	requestCodes(owner: AztecAddress): Promise<OpenedRequest[]>
	/**
	 * Shield births and paid requests, by label. No protected spend selects these notes, so they never show in
	 * `balancesByLabel`; their one way out is `unshieldPublicNotes`.
	 */
	publicNotesByLabel(owner: AztecAddress, read?: PagesRead): Promise<LabelBalances>
	/** A label's public note values, largest first. */
	publicNoteValues(owner: AztecAddress, label: bigint): Promise<bigint[]>
	/**
	 * Moves `amount` of the label's public notes to the public balance, under `from`; the change stays a public note of
	 * the label. No label check applies, so no path is read.
	 * @throws before the handoff, `AMOUNT_INVALID` for an amount of zero or less, and `OVER_NOTE_CAP` when the label's
	 *   8 largest public notes, read again, cannot cover `amount`
	 */
	unshieldPublicNotes(from: AztecAddress, a: { amount: bigint; label: bigint }, on: AztecSendHooks): Promise<Sent>
}

/** Identical exits in one transaction differ only by their message index. */
export interface ExitKey {
	deployment: string
	l2TxHash: Hex
	messageIndexInTx: number
}
/** What an exit's ticket event says, before its transaction is read. */
export type ExitBody = ExitTicket extends infer T ? (T extends ExitTicket ? Omit<T, "l2TxHash" | "messageIndexInTx"> : never) : never

/**
 * A listed exit. `ticket` is null when its transaction could not be read: its message index, which a
 * status read and a collect need, is then unknown, and `key.messageIndexInTx` is its place among the
 * transaction's ticket events paying `key.unread`, the payee it was listed for.
 */
export interface ExitRow {
	key: ExitKey & { unread?: Address }
	body: ExitBody
	ticket: ExitTicket | null
}

/** A listed exit whose ticket was read, with its status. */
export interface ExitView {
	key: ExitKey
	ticket: ExitTicket
	status: ExitStatus
}
export interface ExitPort {
	/**
	 * Every exit paying `payee`, oldest first; one transaction that cannot be read leaves only its own rows without a
	 * ticket. `onRows` hears each transaction's rows once, as they are read, before the listing ends, and never an
	 * empty list: a caller that joins a running listing first hears the rows read so far. `kept` marks a final
	 * transaction's rows that an earlier listing of this session read, which it does not read again.
	 */
	tickets(payee: Address, onRows?: (rows: readonly ExitRow[], kept: boolean) => void): Promise<ExitRow[]>
	/** One ticket's status: larger amounts start sooner, every read in time, and status reads take turns with a listing's. */
	status(t: ExitTicket): Promise<ExitStatus>
	/**
	 * Sends from `from.sender`, through the local demo's dev account only when `from.demo` names the
	 * page's choice of it, or returns the transaction that already settled `t`.
	 */
	settle(t: ExitTicket, from: Pick<Attempt, "sender" | "demo">, on: Pick<SubmitHooks, "handoff">): Promise<Hash>
	/**
	 * Settles 1 to `settleLimit()` tickets of one payee in one Multicall3 transaction from `from.sender`,
	 * as `settle` sends; each outcome, in the order given, is read from the portal after the receipt.
	 * `on.plan` hears which tickets the transaction carries before the wallet is asked to sign it.
	 * @throws as `settle`; once the plan is heard, a failure covers only the tickets it marked `sending`
	 */
	settleBatch(
		ts: readonly ExitTicket[],
		from: Pick<Attempt, "sender" | "demo">,
		on: Pick<SubmitHooks, "handoff"> & { plan?(plan: readonly SettlePlan[]): void },
	): Promise<SettleOutcome[]>
	/** Most tickets one `settleBatch` takes: 0 where Multicall3's pinned code is missing or unread. */
	settleLimit(): Promise<number>
	/** Drops what the reads kept for the session; a read still running keeps nothing it read. */
	forget(): void
}

/** The registry's record and the time of the Aztec block it was read at: one anchor. */
export interface AllowListView {
	record: RootRecord
	/** The anchor block's timestamp: chain time. */
	nowSec: bigint
}

/** A running check's work; `total` is 0 until a tree build starts, while the list downloads and loads. */
export interface AllowListProgress {
	hashed: number
	total: number
}

/** A checked ASP record: the signed part the wallet's request carries and each label's path, never the lists. */
export type CheckedRecord = { liveness: SignedAspRecordV1; paths: ReadonlyMap<bigint, LabelPath> }

/**
 * A screened spend's check of the ASP's record: the text as served, the link's trust with the page's margin, the tip's
 * time and every label the spend takes from, in the order an unlisted one is looked for.
 */
export type RecordCheck = { text: string; trust: AspRecordTrust; tipSec: bigint; labels: readonly bigint[] }

/**
 * A record check's outcome: the checked record; text that is no record (`missing`); a record that leaves a label out
 * (`unlisted`), the first of them, with the Ethereum block it was observed at; a check that failed without refusing the record
 * (`unchecked`); or the record check's own refusal code, the enclave's for a policy refusal, with the record's signing
 * time, which the page says in its own words.
 */
export type RecordResult =
	| { ok: true; checked: CheckedRecord }
	| { ok: false; refusal: "missing" | "unchecked" }
	| { ok: false; refusal: "unlisted"; label: bigint; l1Block: bigint }
	| { ok: false; refusal: "check"; code: string; signedAt: bigint }

/**
 * The lists the page's background load loaded and the record it loaded them for, `null` before any and while a worker
 * takes new ones; `loads` counts the loads ended, so a wait for the next starts from what was read.
 */
export interface LoadedLists {
	view: AllowListView | null
	loads: number
}

/** A background load whose reads and download are done; the worker's step, if any, comes after. */
export interface ListLoad {
	/** Settles as the load ends: whether what checks answer may have changed. `false` for a load `forget` ended. */
	ended: Promise<boolean>
}

export interface AllowListPort {
	/** The record and its time, both read at one block. */
	current(): Promise<AllowListView>
	/**
	 * One background load, the page's only request to the list server: the record now, and its lists' snapshot
	 * downloaded and loaded unless they are loaded already. A list that failed is tried again by a later load once its
	 * backoff has passed, one whose load was stopped only after `checkAgain`. Loads run one at a time; one asked for
	 * while another runs is that one. It settles once the reads and the download are done, before the worker's step,
	 * which waits behind the checks.
	 */
	load(): Promise<ListLoad>
	/** The lists loaded now and how many loads have ended. It reads nothing. */
	loaded(): Promise<LoadedLists>
	/**
	 * How the first load to end once `after` loads have ended ends, at once if one already has: the failure that ended
	 * it, or `null`. It starts no load. @throws AllowListError `LIST_CANCELLED` once `signal` aborts
	 */
	nextLoad(after: number, signal?: AbortSignal): Promise<AllowListCode | null>
	/**
	 * `label`'s state under `view`'s record from the lists loaded, never downloading: with its path to the loaded root
	 * when `ACTIVE`, while that root is `view`'s or its prior. `ACTIVE` comes only from a list's tree built to its posted
	 * root, `ABSENT` only once every non-empty list's tree is and only for `view`'s own lists; an empty list holds no
	 * label. A record without lists rejects with `LIST_NOT_POSTED` before the first post and `LIST_RESETTING` after a
	 * reset; lists not loaded with `LIST_LOADING`, or with the failure their load holds. Checks run one at a time, in
	 * call order, with the loads.
	 * @throws AllowListError
	 */
	check(view: AllowListView, label: bigint): Promise<LabelCheck>
	/**
	 * Called with the running check's progress whenever it moves, and `null` once it ends. A check that
	 * downloads and hashes nothing reports neither unless it runs long enough to need its Cancel.
	 */
	onProgress(f: (p: AllowListProgress | null) => void): () => void
	/**
	 * Stops the running load or check and every queued one: each rejects with `LIST_CANCELLED`. A snapshot that only
	 * waits its turn is kept for the next load, and so is the one a stopped load was taking.
	 */
	cancel(): void
	/** Lets the next load try `view`'s lists again after a stopped one; whether there was one to clear. It loads nothing. */
	checkAgain(view: AllowListView): boolean
	/** Ends a load under way and drops the lists loaded, the snapshot kept and every failure held: at a disconnect or sign-out. */
	forget(): void
	/**
	 * The ASP's signed record checked for a private send at the tip read when its turn comes, which it answers with: off
	 * the page's main thread where the page has a worker, queued with the checks, shown and stopped by `cancel` as they are.
	 * @throws AllowListError `LIST_CANCELLED`; `LIST_UNAVAILABLE` when the tip or the check could not be had, never for
	 *   the record
	 */
	checkRecord(c: Omit<RecordCheck, "tipSec">): Promise<{ view: AllowListView; result: RecordResult }>
}

/** Latest block timestamps in seconds: chain time, which on a local chain moves only with blocks. Never `Date.now()`. */
export interface ChainClock {
	aztecNow(): Promise<bigint>
	l1Now(): Promise<bigint>
	/** The Aztec node's finalized block number: its epoch proof sits in a finalized Ethereum block. */
	aztecFinalized(): Promise<number>
}

/**
 * An Aztec transaction as the page's node reads it now: `pending` while its pool still lists it, `dropped` once
 * the node knows it neither from a block nor from its pool. A revert's `final` is the node's own word that its
 * block is finalized.
 */
export type AztecReceipt =
	| { status: "success" }
	| { status: "reverted"; block: number; blockHash?: Hex; final: boolean }
	| { status: "pending" }
	| { status: "dropped" }

/**
 * One node server's view of a send, read in one request: its receipt, the timestamp of the block the page saw it
 * revert in (`null` when this server has no block with that hash, or none was asked), the checkpointed tip's
 * timestamp, and the rollup's slot duration in seconds.
 */
export interface RevertView {
	receipt: AztecReceipt
	blockTime: bigint | null
	checkpointed: bigint
	slotSeconds: number
}

/**
 * A request's payment as the token logged it, with the amount it paid and whether its block is final, or none yet,
 * or not known yet because the read stopped at its limit and goes on at the next one.
 */
export type RequestStatus = { status: "paid"; amount: bigint; final: boolean } | { status: "waiting" } | { status: "checking" }

export interface ReceiptPort {
	/** @throws on a failed read, which tells the page nothing */
	aztec(txHash: Hex): Promise<AztecReceipt>
	/**
	 * `txHash`'s {@link RevertView}, with `blockHash` the block it reverted in when it did, as one request to the node.
	 * The page assumes one server answers each such request, so every part describes that server; an endpoint whose
	 * servers answer one request's calls separately, or two requests from servers that are each catching up, can end
	 * a hold early.
	 * @throws on a failed read or an answer missing any part
	 */
	aztecRevertView(txHash: Hex, blockHash?: Hex): Promise<RevertView>
	/**
	 * Whether the token has logged a payment of request `commitment`, a request the account's listing
	 * holds, the amount that payment logged, and whether its block is at or below the finalized tip of
	 * the same read. The node is asked for every payment the token logged from the start of the 1,024-block
	 * window that holds the account's earliest listed opening or, for an opening listed before it was
	 * final, one block past the lowest finalized tip read before a listing of it at that block, never
	 * for this one; the reads of finalized blocks are not repeated for the same requests, and each read
	 * stops after 500 pages, answering `checking` when it got further than the last one.
	 * @throws on a failed read, an inconclusive one, or a commitment no listing holds
	 */
	requestStatus(commitment: bigint): Promise<RequestStatus>
	/**
	 * Drops every listing and scan `requestStatus` keeps, as Forget this device does. A listing or scan under way, or
	 * asked for before and started after, keeps nothing; a status asked for afterwards needs a listing again.
	 */
	forgetRequestStatuses(): void
}

/** Waits that are not chain time (the prove deadline, the preflight's age), injected so tests run them virtually. */
export interface Timer {
	/** Milliseconds on a monotonic clock. */
	now(): number
	/** Resolves `true` after `ms`, or `false` as soon as `signal` aborts; never rejects. */
	sleep(ms: number, signal?: AbortSignal): Promise<boolean>
}

/** Which functions a deployment has: the labelled token's stages A to C, then the hub's public exit (2d) and its private exit (2e). */
export type Stage = "2a" | "2b" | "2c" | "2d" | "2e"

export interface Deployment {
	/** `chainId:portal:hub`, lower case. */
	readonly id: string
	readonly chainId: number
	readonly stage: Stage
	readonly portal: Address
	readonly hub: AztecAddress
	readonly token: AztecAddress
	readonly sponsoredFpc: AztecAddress
	readonly decimals: number
	readonly symbol: string
	/** Its claims publish an S1 the page seals to the enclave signer; absent where they publish none. */
	readonly claimS1?: true
	/** Its hub is checked, so the token's discovery stores a protected output only under an S1; absent where it is not. */
	readonly checkedHub?: CheckedHubPolicy
	/** The build bundles no exit co-signer, so it refuses every exit; absent where it bundles one. */
	readonly noExitCosigner?: true
}
