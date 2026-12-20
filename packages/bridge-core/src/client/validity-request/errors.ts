const VALIDITY_REQUEST_FAILURES = [
	/** The manifest names no bridge, pins no enclave (`teeRegistry`, `teeL2Recipient`), or records no `registryArgs`. */
	"MANIFEST_INCOMPLETE",
	/** The claims are empty, the seed is zero, or a draft's field is out of its range; the error names none of them. */
	"INPUT_INVALID",
	/** The factory holds no registration of the pool's asset: no hub took the asset yet. */
	"NOT_REGISTERED",
	/** The node has no instance at the hub, the token or the ASP registry. */
	"INSTANCE_NOT_FOUND",
	/** An instance was not initialized with the arguments the deployment names, or carries immutables. */
	"INSTANCE_MISMATCH",
	/** The factory's register message or a claim's message is not in the anchor's L1→L2 tree. */
	"MESSAGE_NOT_IN_ANCHOR",
	/** The signed S1's signature recovers no key, or another key than the one it names. */
	"S1_INVALID",
	/** The enclave registry holds no registration message for the key that signed the S1. */
	"SIGNER_UNREGISTERED",
	/**
	 * The node or the L1 RPC answered what no chain holds: an instance that does not derive its address, a witness at
	 * another leaf or one that folds to another root, a leaf index outside the L1→L2 tree.
	 */
	"NODE_INCONSISTENT",
] as const

export type ValidityRequestFailure = (typeof VALIDITY_REQUEST_FAILURES)[number]

/** Why a validity request could not be built, or a signed S1 published, from what the chains hold. */
export class ValidityRequestError extends Error {
	constructor(readonly code: ValidityRequestFailure) {
		super(`validity request: ${code}`)
		this.name = "ValidityRequestError"
	}
}

export const fail = (code: ValidityRequestFailure): never => {
	throw new ValidityRequestError(code)
}
