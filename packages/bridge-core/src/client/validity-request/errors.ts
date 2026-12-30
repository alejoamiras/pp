import type { ValidityRefusal } from "@pp/tee-policy/refusals"

const VALIDITY_REQUEST_FAILURES = [
	/**
	 * The manifest names no bridge, pins no enclave (`teeRegistry`, `teeL2Recipient`), or records no `registryArgs` with
	 * the ASP key and window.
	 */
	"MANIFEST_INCOMPLETE",
	/**
	 * The claims are empty, the seed is zero, or a draft's field is out of its range; or a simulation reported an output
	 * the token does not write. The error names none of the values.
	 */
	"INPUT_INVALID",
	/** The factory holds no registration of the pool's asset: no hub took the asset yet. */
	"NOT_REGISTERED",
	/** The node has no instance at the hub, the token or the ASP registry. */
	"INSTANCE_NOT_FOUND",
	/** An instance was not initialized with the arguments the deployment names, or carries immutables. */
	"INSTANCE_MISMATCH",
	/**
	 * The factory's register message or a claim's message is not in the anchor's L1→L2 tree, or a creating S1's signer
	 * registration is not in the tree of the anchor's last archived block.
	 */
	"MESSAGE_NOT_IN_ANCHOR",
	/**
	 * A spent note's creating transaction, or its S1's anchor, is not the anchor block or a block of the anchor's
	 * archive: unknown to the node, later, or on another branch.
	 */
	"NOT_IN_ANCHOR",
	/**
	 * A spending request's simulation reports an output it holds no note hash for: a note the same transaction created
	 * and spent, whose creation no transaction proves. The caller splits the transaction.
	 */
	"PENDING_SPEND",
	/** A screened spend's label has no path among the caller's: the ASP record the request carries does not list it. */
	"ASP_PATH_MISSING",
	/**
	 * A signed ASP record or its lists are not in the version-1 wire form: a key missing or unknown, a number that is no
	 * decimal string, a word or a leaf out of its range, a list past `MAX_LEAVES`, or birth leaves out of order.
	 */
	"ASP_RECORD_MALFORMED",
	/** A signed ASP record's pool or birth list does not rebuild the root the record names. */
	"ASP_LISTS_MISMATCH",
	/** A signed ASP record the enclave still takes at the anchor leaves less of its window than the caller's margin. */
	"ASP_RECORD_MARGIN",
	/**
	 * The shared policy refuses the assembled request, or its ASP record checks refuse a signed record; the error's
	 * `refusal` is the policy's own code.
	 */
	"POLICY_REFUSED",
	/**
	 * The signed S1's signature recovers no key, or another key than the one it names; or a spent note's creating
	 * transaction published not exactly one well-formed S1 for the link.
	 */
	"S1_INVALID",
	/** The enclave registry holds no registration message for the key that signed the S1. */
	"SIGNER_UNREGISTERED",
	/**
	 * The L1→L2 tree at the request's anchor does not hold the enclave key's registration message yet, so a recipient's
	 * wallet may not find the key its S1 names. A later anchor holds it once the message reaches Aztec.
	 */
	"SIGNER_NOT_IN_ANCHOR",
	/**
	 * The node or the L1 RPC answered what no chain holds: an instance that does not derive its address, a witness at
	 * another leaf or one that folds to another root, a leaf index outside the L1→L2 tree.
	 */
	"NODE_INCONSISTENT",
] as const

export type ValidityRequestFailure = (typeof VALIDITY_REQUEST_FAILURES)[number]

/** Why a validity request could not be built, or a signed S1 published, from what the chains hold. */
export class ValidityRequestError extends Error {
	constructor(
		readonly code: ValidityRequestFailure,
		/** With `POLICY_REFUSED`, the policy's refusal code, which names a check and never a value. */
		readonly refusal?: ValidityRefusal,
	) {
		super(refusal ? `validity request: ${code} (${refusal})` : `validity request: ${code}`)
		this.name = "ValidityRequestError"
	}
}

export const fail = (code: ValidityRequestFailure): never => {
	throw new ValidityRequestError(code)
}
