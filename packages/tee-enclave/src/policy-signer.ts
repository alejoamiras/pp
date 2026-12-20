import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import type { ValidityBodyV1 } from "@pp/tee-policy/s1"
import type { SettleRequestV2, SettleV2, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { SETTLE_REFUSALS, VALIDITY_REFUSALS, ValidityRefusedError } from "@pp/tee-policy/refusals"
import { type CosignExitV2, SettleRefusedError, checkSettle } from "@pp/tee-policy/settle"

import { zodFor } from "@aztec-labs/foundation/schemas"
import { z } from "zod"

import type { Cosigner } from "./cosigner"

type Hex = `0x${string}`

/** An S1 as the enclave answers it; the client adds `registrationLeafIndex` from the registration it pinned. */
export type SignedValidityV1 = ValidityBodyV1 & { signer: Hex; signature: Hex }

const hex = (bytes: number) =>
	z
		.string()
		.regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`))
		.transform((v) => v as Hex)
const words = (min: number, max: number) => z.array(hex(32)).min(min).max(max)

/** The enclave's answer to `signValidity`, each list within its per-transaction bound. */
export const SignedValidityV1Schema = zodFor<SignedValidityV1>()(
	z.object({
		linkHash: hex(32),
		anchorBlockHash: hex(32),
		requiredNullifiers: words(1, MAX_NULLIFIERS_PER_TX),
		siloedNoteHashes: words(0, MAX_NOTE_HASHES_PER_TX),
		exitMessageHashes: words(0, MAX_L2_TO_L1_MSGS_PER_TX),
		signer: hex(20),
		signature: hex(65),
	}),
)

/**
 * The checks the enclave runs before it signs. Each returns what is signed, or throws its refusal
 * (`SettleRefusedError`, `ValidityRefusedError`); anything else it throws is the enclave's fault.
 */
export type EnclavePolicy = {
	checkSettle(req: SettleRequestV2): Promise<CosignExitV2>
	checkValidity(req: ValidityRequestV1): Promise<ValidityBodyV1>
}

/** The policy the image runs. */
export const ENCLAVE_POLICY: EnclavePolicy = {
	checkSettle,
	// Replaced by `@pp/tee-policy/validity`'s `checkValidity` once it lands; until then every validity request faults.
	checkValidity: () => Promise.reject(new Error("checkValidity is not wired")),
}

/** What the dispatcher signs through; mirrors `@pp/tee-policy`'s `PolicySigner` once its `signValidity` answers this. */
export interface PolicySigner {
	cosignSettle(req: SettleRequestV2): Promise<SettleV2>
	signValidity(req: ValidityRequestV1): Promise<SignedValidityV1>
}

/** Anything a check throws but a refusal of its own method: the enclave's fault, whose code is `UNAVAILABLE`. */
export class PolicyFault extends Error {
	override name = "PolicyFault"
}

const isSettleRefusal = (err: unknown) => err instanceof SettleRefusedError && (SETTLE_REFUSALS as readonly string[]).includes(err.code)
const isValidityRefusal = (err: unknown) =>
	err instanceof ValidityRefusedError && (VALIDITY_REFUSALS as readonly string[]).includes(err.code)

/** `check`'s result; a throw that `isRefusal` does not take reaches the caller as a `PolicyFault`, never as its code. */
async function refusingOnly<T>(check: () => Promise<T>, isRefusal: (err: unknown) => boolean): Promise<T> {
	try {
		return await check()
	} catch (err) {
		if (isRefusal(err)) throw err
		throw new PolicyFault()
	}
}

/**
 * The dispatcher's one signer: each method runs its check in the worker, then asks the main thread's signer, which
 * alone holds the key and its memos.
 */
export class EnclavePolicySigner implements PolicySigner {
	constructor(
		private readonly policy: EnclavePolicy,
		private readonly cosigner: Cosigner,
	) {}

	async cosignSettle(req: SettleRequestV2): Promise<SettleV2> {
		const cosign = await refusingOnly(() => this.policy.checkSettle(req), isSettleRefusal)
		return this.cosigner.cosign(cosign, req.checkpointNumber)
	}

	/** Signs and answers the five fields of the body, whatever else the check returns. */
	async signValidity(req: ValidityRequestV1): Promise<SignedValidityV1> {
		const checked = await refusingOnly(() => this.policy.checkValidity(req), isValidityRefusal)
		const { linkHash, anchorBlockHash, requiredNullifiers, siloedNoteHashes, exitMessageHashes } = checked
		const body: ValidityBodyV1 = { linkHash, anchorBlockHash, requiredNullifiers, siloedNoteHashes, exitMessageHashes }
		return { ...body, ...(await this.cosigner.signValidity(body)) }
	}
}
