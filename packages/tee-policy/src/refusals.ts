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
	/** S1's signature is not canonical or does not verify under the key S1 publishes, or its `linkHash` is not `core`'s. */
	"S2_S1_INVALID",
	/** `reg` does not prove S1's signer's `register_signer` leaf in a block of `archiveRoot`. */
	"S2_SIGNER_UNREGISTERED",
	/** S1's required nullifiers are empty or not all in T's. */
	"S2_NULLIFIERS",
	/** `anchor` is not S1's anchor block, or is not in `archiveRoot`. */
	"S2_ANCHOR",
	/** S1 is screened and T's block is later than S1's anchor block plus `SPEND_WINDOW`. */
	"S2_EXPIRED",
	/** T carries the message more times than S1's exits list it. */
	"S2_EXIT_COUNT",
] as const

export type SettleRefusal = (typeof SETTLE_REFUSALS)[number]

/** Whether a request's parts fit its kind (`./validity`). */
export const KIND_REFUSALS = [
	/**
	 * The parts do not fit the kind: a claims request holds claims only, with no spend, exit or ASP part; a ragequit
	 * holds spends and exits, every exit a ragequit of one part, with no claim or ASP part; a screened request holds
	 * spends and an ASP part, every exit a screened one, with no claim.
	 */
	"S1_KIND_PARTS",
] as const

/** A screened request's token class (`./screened`). */
export const CLASS_REFUSALS = [
	/** The hub names a token class `SCREENED_TOKEN_CLASSES` does not list: one with no screened expiry, or an unknown one. */
	"S1_SCREENED_CLASS",
] as const

/** The link check of a validity request (`./link`), in the order it makes them. */
export const LINK_REFUSALS = [
	/** A chain id or rollup version no Aztec actor can name. */
	"S1_LINK_MALFORMED",
	/**
	 * The hub's preimage does not derive `core.hub`, its second argument is no L1 address, or its TEE registry and L2
	 * recipient are not `core`'s.
	 */
	"S1_LINK_HUB",
	/**
	 * The registry's preimage does not derive the registry the hub names, or its ASP key is no non-zero L1 address or
	 * its window no non-zero u32: the values its constructor refuses.
	 */
	"S1_LINK_REGISTRY",
	/**
	 * No `register` message from the hub's factory, naming `core.portal`, is in the anchor's L1→L2 tree, or a metadata
	 * word is wider than the 31 bytes the factory writes.
	 */
	"S1_LINK_REGISTER",
	/** The hub derives another token than `core.token` from that message. */
	"S1_LINK_TOKEN",
] as const

/** Each spend's binder (`./binder`), then its provenance (`./provenance`) in the order that makes its checks. */
export const SPEND_REFUSALS = [
	/** The spend's `nhkM` is not its owner's: `hash(nhkM·G)` is not the `npkMHash` the owner's address commits to. */
	"S1_BINDER",
	/** The creating tx's effect, recomputed from the hints, is not in the anchor block or a block of its archive. */
	"S1_INPUT_TX",
	/** No private log of the creating tx is under the token's validity tag. */
	"S1_INPUT_S1_MISSING",
	/** The logs under that tag start with two complete S1s, whatever follows them. */
	"S1_INPUT_S1_MANY",
	/** The logs under that tag are not one S1, and do not start with two complete ones. */
	"S1_INPUT_S1_MALFORMED",
	/**
	 * The creating S1's signature is not canonical or does not verify under the key the S1 publishes, or its `linkHash` is
	 * not this request's.
	 */
	"S1_INPUT_S1_INVALID",
	/** `creation.reg` does not prove that key's `register_signer` leaf in the L1→L2 tree of a block of the anchor's archive. */
	"S1_INPUT_SIGNER",
	/**
	 * The note's siloed hash is not listed once in the creating S1, or not exactly one of the creating tx's note hashes
	 * is its unique hash; a note field outside the token's ranges hashes to no listed note.
	 */
	"S1_INPUT_NOTE",
	/** The creating S1's required nullifiers are not all among the creating tx's; an empty list does not decode as an S1. */
	"S1_INPUT_NULLIFIERS",
	/** `creation.s1Anchor` is not the creating S1's anchor block, or is not in the anchor's archive. */
	"S1_INPUT_ANCHOR",
	/** The creating S1 is screened and the creating tx's block is later than its anchor block plus `SPEND_WINDOW`. */
	"S1_INPUT_EXPIRED",
] as const

/** The checks of a claims request's claims (`./claims`), in the order it makes them. */
export const CLAIM_REFUSALS = [
	/** A recipient is no Grumpkin point's x: the token mints to no address it cannot deliver to. */
	"S1_CLAIM_RECIPIENT",
	/** A claim's bridge message, from `core.portal` to `core.hub` under the recipient's secret, is not in the anchor's L1→L2 tree. */
	"S1_CLAIM_MESSAGE",
	/** The outputs are not the claims' mints, one for each claim in order, to its recipient under its label and amount. */
	"S1_CLAIM_OUTPUT",
] as const

/** A ragequit's own rule (`./validity`). */
export const RAGEQUIT_REFUSALS = [
	/**
	 * The spends have more than one owner, or an output is not owned by theirs: a ragequit burns its caller's notes and
	 * returns the change to them, so any other output would move value without the ASP check.
	 */
	"S1_RAGEQUIT_OWNER",
] as const
/** A screened request's own rule (`./validity`). */
export const SCREENED_REFUSALS = [
	/**
	 * The spends have more than one owner: every screened call of the token and the hub spends its caller's notes
	 * only, so a transaction that spent two owners' would revert. Its outputs and exits pay anyone.
	 */
	"S1_SCREENED_OWNER",
] as const

/** Conservation's checks of a validity request (`./conservation`), in the order it makes them. */
export const CONSERVATION_REFUSALS = [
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
	/**
	 * An amount is 0, or does not fit 128 bits; an exit message with no part is an amount of 0, and one whose parts sum
	 * past 128 bits is a message the hub cannot make.
	 */
	"S1_VALUE_RANGE",
	/** Some label's inputs are not its outputs plus its exit parts. */
	"S1_UNBALANCED",
] as const

/** The exits' messages (`./exits`). */
export const EXIT_REFUSALS = [
	/** An exit's payee is zero or the portal, both of which the hub refuses. */
	"S1_EXIT_PAYEE",
] as const

/** The ASP check of a screened request (`./asp`), in the order it makes them. */
export const ASP_REFUSALS = [
	/** A screened request carries no ASP part. */
	"S1_ASP_MISSING",
	/** The registry's window is 0, or does not fit a u32. */
	"S1_ASP_WINDOW",
	/** A record word is out of its range, or `root` is 0 or not `combineRoots(poolRoot, birthRoot)`. */
	"S1_ASP_RECORD",
	/** The signature is not in its canonical form, or recovers another key than the registry's for this binding. */
	"S1_ASP_SIGNATURE",
	/** `signedAt` is after the anchor, or more than the registry's window before it. */
	"S1_ASP_STALE",
	/** `rootTime` is after `signedAt`, or more than `MAX_OBSERVATION_LAG` before it. */
	"S1_ASP_OBSERVATION",
	/** No member. */
	"S1_ASP_NO_MEMBER",
	/** A member's label is 0, or not below the field modulus. */
	"S1_ASP_LABEL",
	/** A member's path has depth 0, or is not a path the circuit takes. */
	"S1_ASP_PATH",
	/** The first member proves neither live root, or another member does not prove the root the first one matched. */
	"S1_ASP_NOT_MEMBER",
] as const

/** What a screened request's ASP members must prove (`./screened`), once the ASP check holds. */
export const ASP_LABEL_REFUSALS = [
	/** The members' labels are not the spends' labels, each once: every label spent is proven, and nothing else is. */
	"S1_ASP_LABELS",
] as const

/** Why the policy refuses a validity request, in the order `checkValidity` checks. No enclave method answers with these yet. */
export const VALIDITY_REFUSALS = [
	...KIND_REFUSALS,
	...CLASS_REFUSALS,
	...LINK_REFUSALS,
	...SPEND_REFUSALS,
	...CLAIM_REFUSALS,
	...RAGEQUIT_REFUSALS,
	...SCREENED_REFUSALS,
	...CONSERVATION_REFUSALS,
	...EXIT_REFUSALS,
	...ASP_REFUSALS,
	...ASP_LABEL_REFUSALS,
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
