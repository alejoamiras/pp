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

/** Every code a recording may name as the refusal it expects. Validity refusals join this set with their checks. */
export type RefusalCode = SettleRefusal
