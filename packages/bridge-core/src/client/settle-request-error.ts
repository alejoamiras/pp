/** Apart from `settle-request`, so the error boundary names these codes without loading the request's builder. */
const SETTLE_REQUEST_FAILURES = [
	/** The node has no mined effect for the ticket's transaction. */
	"TX_NOT_FOUND",
	/** The message at the ticket's index in T's proven effect is not the ticket's message. */
	"MESSAGE_MISMATCH",
	/** The transaction's block is not in the proven archive: its checkpoint is not proven yet. */
	"NOT_IN_ARCHIVE",
	/** No log under the token's S1 tag is in the transaction. */
	"S1_MISSING",
	/** The logs under the tag split into two complete S1s. */
	"S1_MANY",
	/** The logs under the tag are not one S1, nor two complete ones. */
	"S1_MALFORMED",
	/**
	 * S1's signature is not canonical (`canonicalSignatureV1`) or does not verify under the key S1 publishes.
	 */
	"S1_INVALID",
	/** S1's anchor block is unknown to the node or not in the proven archive. */
	"ANCHOR_NOT_IN_ARCHIVE",
	/** The enclave registry holds no registration message for the key that signed S1. */
	"SIGNER_UNREGISTERED",
	/** The signer's registration message is not in the L1→L2 tree of the proven archive's last block yet. */
	"REGISTRATION_NOT_IN_ARCHIVE",
	/**
	 * The node's answers contradict each other or the chain, or a witness it gave does not fold to the root it is for.
	 * A node that withholds the registration's leaf yields `REGISTRATION_NOT_IN_ARCHIVE` instead: only liveness is lost.
	 */
	"NODE_INCONSISTENT",
] as const

export type SettleRequestFailure = (typeof SETTLE_REQUEST_FAILURES)[number]

/** Whether `code` is one of the failures a settle request is refused with: the codes an error may carry out. */
export const isSettleRequestFailure = (code: unknown): code is SettleRequestFailure =>
	(SETTLE_REQUEST_FAILURES as readonly unknown[]).includes(code)

/** Why a settle request could not be built from what the chains hold. */
export class SettleRequestError extends Error {
	constructor(readonly code: SettleRequestFailure) {
		super(`settle request: ${code}`)
		this.name = "SettleRequestError"
	}
}
