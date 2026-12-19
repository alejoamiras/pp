/**
 * Why the policy refuses a settle request, one code per check it makes, in the order it makes them. A refused
 * recording names the code its first failing check gives, and a test asserts that exact code.
 */
export const SETTLE_REFUSALS = [
	/** `core` is no link: `linkHashV1` refuses one of its fields, or its chain id or rollup version is larger than
	 * Aztec's actors hold. */
	"S2_LINK_MALFORMED",
	/** T's effect, recomputed from the hints, is not a leaf of a block in `archiveRoot`. */
	"S2_TX_NOT_IN_ARCHIVE",
	/** T has no L2→L1 message at `indexInTx`. */
	"S2_NO_MESSAGE",
	/** No S1 header under `core.token`'s validity tag is in T's private logs. */
	"S2_S1_MISSING",
	/** The logs under that tag start with two complete S1s, whatever follows them. */
	"S2_S1_MANY",
	/** The logs under that tag are not one S1, and do not start with two complete ones. */
	"S2_S1_MALFORMED",
	/** S1's signature does not verify, or its `linkHash` is not `core`'s. */
	"S2_S1_INVALID",
	/** `reg` does not prove S1's signer's `register_signer` leaf in a block of `archiveRoot`. */
	"S2_SIGNER_UNREGISTERED",
	/** S1's required nullifiers are empty or not all in T's. */
	"S2_NULLIFIERS",
	/** `anchor` is not S1's anchor block, or is not in `archiveRoot`. */
	"S2_ANCHOR",
	/** T's block is later than S1's expiry allows. */
	"S2_EXPIRED",
	/** T carries the message more times than S1's exits list it. */
	"S2_EXIT_COUNT",
] as const

export type SettleRefusal = (typeof SETTLE_REFUSALS)[number]

/**
 * Why the policy refuses a validity request, in the order its checks run. Only conservation's checks exist so far;
 * no enclave method answers with these yet.
 */
export const VALIDITY_REFUSALS = [
	/**
	 * More inputs, outputs or exit messages than one tx has nullifiers, note hashes or messages for, or an exit message
	 * of more parts than a pair exit's.
	 */
	"S1_TOO_MANY",
	/** No input, so no nullifier ties the S1 to the tx that spends it. */
	"S1_NO_NULLIFIER",
	/** Two inputs carry one nullifier: one note or claim counted twice. */
	"S1_NULLIFIER_REPEATED",
	/** Two outputs have one siloed note hash. */
	"S1_OUTPUT_REPEATED",
	/** A label is 0, or not below the field modulus. */
	"S1_LABEL_RANGE",
	/** An amount is 0, or does not fit 128 bits; an exit message with no part is an amount of 0. */
	"S1_VALUE_RANGE",
	/** Some label's inputs are not its outputs plus its exit parts. */
	"S1_UNBALANCED",
] as const

export type ValidityRefusal = (typeof VALIDITY_REFUSALS)[number]

/** A validity request the policy refuses; `code` is all an answer says about it. */
export class ValidityRefusedError extends Error {
	constructor(readonly code: ValidityRefusal) {
		super(`validity refused: ${code}`)
		this.name = "ValidityRefusedError"
	}
}

/** Every code a recording may name as the refusal it expects. Validity refusals join it once a method checks them. */
export type RefusalCode = SettleRefusal
