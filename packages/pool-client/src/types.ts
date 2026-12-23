import type { Address, Hash, Hex } from "viem"

export type PoolConfig = {
	chainId: number
	l1Rpc: string
	poolVault: Address
	entrypoint: Address
	aspRegistry: Address
	keystore: Address
	asset: Address
	deployBlock: bigint
	aspApiUrl: string
}

/** `pending` covers both a label under review and one the ASP declined: the set cannot tell them apart. */
export type NoteStatus = "inactive" | "pending" | "approved" | "revoked" | "spent" | "exiting" | "exited"

export type PoolNoteView = { commitment: bigint; label: bigint; value: bigint; asset: Address; status: NoteStatus }

export type TransactProof = {
	pA: readonly [bigint, bigint]
	pB: readonly [readonly [bigint, bigint], readonly [bigint, bigint]]
	pC: readonly [bigint, bigint]
	pubSignals: readonly (readonly bigint[])[]
}

export type NoteData = { hint: Hex; data: Hex }

/** `commitment == Poseidon(precommitment, label)`. */
export type ChangeOpening = { commitment: bigint; precommitment: bigint; label: bigint; value: bigint }

/** Deep-frozen. Forward `proof`, `{processor, data}` and `noteData` unchanged: the proof's context binds them. */
export type PreparedSpend = {
	proof: TransactProof
	noteData: readonly NoteData[]
	processor: Address
	data: Hex
	nullifier: bigint
	spentCommitment: bigint
	change: ChangeOpening
	amount: bigint
	asset: Address
	aspRoot: bigint
}

export type SpendRequest = { note: bigint; amount: bigint; processor: Address; data: Hex }

export type StaleRoot = "STATE_ROOT_STALE" | "KEYSTORE_ROOT_STALE" | "ASP_ROOT_STALE"

/** One keystore call, deep-frozen. Send it only from `from`: the keystore registers the sender, never an argument. */
export type RegistrationCall = {
	readonly function: "setAuthPolicy" | "setViewingKey"
	readonly from: Address
	readonly to: Address
	readonly data: Hex
	readonly value: 0n
}

export type RegistrationStep = { readonly status: "registered" } | { readonly status: "send"; readonly call: RegistrationCall }

/** One call of a deposit. Send it only from `from`: the token debits and the entrypoint pulls from the sender. */
export type DepositCall = {
	readonly kind: "approve" | "deposit"
	readonly from: Address
	readonly to: Address
	readonly data: Hex
	readonly value: 0n
}

/**
 * Deep-frozen. `calls` is the approvals that leave the entrypoint's allowance at exactly `debit`, encoded by this
 * client for the pool's asset and entrypoint, then the SDK's deposit, checked against the asset config read from
 * the chain and against this client's keys.
 */
export type PreparedDeposit = {
	value: bigint
	fee: bigint
	/** `value + fee`, what the entrypoint pulls from the owner. */
	debit: bigint
	asset: Address
	/** The block the fee and the allowance behind `calls` were read at: the allowance is the plan's at this block and any later one until it moves. */
	readAt: bigint
	commitment: bigint
	label: bigint
	calls: readonly DepositCall[]
}

export interface PoolClient {
	/** Syncs, then lists this client's notes, zero-value change included. */
	notes(): Promise<PoolNoteView[]>
	/** Proves a one-input spend of `amount` to `processor` with `data`; the rest returns as change. Never submits. */
	prepareSpend(a: SpendRequest): Promise<PreparedSpend>
	/**
	 * The change of the spend that published `spentNullifier`, recovered from the chain alone. With `inTx`, the spend's
	 * own transaction, from that receipt and no log read: `NULLIFIER_NOT_FOUND` when it holds no such spend, or none whose
	 * change opens to this client, and viem's error when the endpoint has no such receipt. Without it, from a log scan of
	 * the vault from its deploy block, one 1,000-block window a request, for a caller that knows only the nullifier.
	 */
	changeOpening(spentNullifier: bigint, inTx?: Hash): Promise<ChangeOpening>
	/** For a note this client holds; `NOTE_NOT_FOUND` otherwise. */
	nullifierOf(commitment: bigint): Promise<bigint>
	/** Re-runs every spend check on `s`, change decryption included. */
	assertRecoverable(s: PreparedSpend): Promise<void>
	/** Throws a stale-root code if the vault would refuse `s`'s roots at the latest block. Call right before broadcasting. */
	assertFresh(s: PreparedSpend): Promise<void>
	/**
	 * `registered` once the keystore holds this client's nullifying-key hash and viewing key for the owner,
	 * else the one call that sets the next of them. The auth policy itself is not readable: one the owner
	 * rotated with `updateAuthPolicy` still reads `registered`, and this client's spends then fail to prove.
	 * Never sends: send the call, wait for its successful receipt, and ask again with the receipt's block
	 * as `after`. @throws PoolClientError `KEYSTORE_MISMATCH`, `REGISTERED_TO_OTHER_KEYS`
	 */
	registrationStep(after?: bigint): Promise<RegistrationStep>
	/**
	 * Proves a deposit of `value` in the pool's asset to this client's owner. Never sends: send `calls` in
	 * order from the owner, each after the previous one's successful receipt. The approvals set the allowance
	 * read here to exactly the debit, a zero reset first when another non-zero allowance stands, so prepare again
	 * if it moved. Needs no balance and no signer.
	 * @throws PoolClientError `AMOUNT_OUT_OF_RANGE`, `ASSET_NOT_ENABLED`, `DEPOSIT_CHECK_FAILED`
	 */
	prepareDeposit(value: bigint): Promise<PreparedDeposit>
}
