/**
 * S1: whether the enclave signs a transaction's validity, and the body it signs. Every value the body lists is derived
 * here from checked inputs, never taken from the request. Claims are the one kind signed so far.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { labelledNoteHash, siloedNoteHash } from "@pp/bridge-spec/aztec/notes"
import type { ValidityBodyV1 } from "@pp/bridge-spec/aztec/validity"
import { type ClaimFlow, checkClaims } from "./claims"
import { checkConservation } from "./conservation"
import { checkLink } from "./link"
import type { CreatedNote, ValidityRequestV1 } from "./policy-signer"
import { type ValidityRefusal, ValidityRefusedError } from "./refusals"

type Hex = `0x${string}`

/** `LabelledToken`'s `private_balances`, the slot of every note the policy lists; a test pins it to the artifact. */
export const PRIVATE_BALANCES_SLOT = 10n

const refuse = (code: ValidityRefusal): never => {
	throw new ValidityRefusedError(code)
}

const word = (v: bigint): Hex => new Fr(v).toString() as Hex

/**
 * `o`'s siloed note hash as the token inserts it into `private_balances`. Each output is a claim's mint by then, so its
 * value is that claim's amount, which its message content holds to 1..2^128−1.
 */
async function siloedOutput(o: CreatedNote, token: AztecAddress) {
	const value = o.value
	const label = o.label.toBigInt()
	const noteHash = await labelledNoteHash({
		owner: o.owner,
		label,
		randomness: o.randomness.toBigInt(),
		storageSlot: PRIVATE_BALANCES_SLOT,
		value,
	})
	return { label, value, siloedHash: await siloedNoteHash({ contract: token, noteHash }) }
}

/** Whether `outputs` are the claims' mints, one for each claim in order; each note's randomness is the client's. */
const mintsMatch = (claims: readonly ClaimFlow[], outputs: readonly CreatedNote[]): boolean =>
	claims.length === outputs.length &&
	claims.every(({ mint }, i) => {
		const o = outputs[i]!
		return o.owner.equals(mint.owner) && o.label.toBigInt() === mint.label && o.value === mint.value
	})

/** Refuses a request whose kind the policy signs no S1 for, or whose parts do not fit its kind. */
function checkKind(req: ValidityRequestV1): void {
	if (req.kind !== "claims") refuse("S1_KIND_UNSIGNED")
	if (req.claims.length === 0 || req.spends.length > 0 || req.exits.length > 0 || req.asp !== undefined) refuse("S1_KIND_PARTS")
}

/**
 * The body of the S1 the enclave signs for `req`, once every check holds.
 * @throws ValidityRefusedError with the code of the first check that fails, in `VALIDITY_REFUSALS`' order
 */
export async function checkValidity(req: ValidityRequestV1): Promise<ValidityBodyV1> {
	checkKind(req)
	const link = await checkLink(req.core, req.proof, req.anchor)
	const claims = await checkClaims(req.claims, link)
	if (!mintsMatch(claims, req.outputs)) refuse("S1_CLAIM_OUTPUT")
	const outputs = await Promise.all(req.outputs.map((o) => siloedOutput(o, link.token)))
	checkConservation({ inputs: claims.map((c) => c.input), outputs, exits: [] })
	return {
		kind: req.kind,
		linkHash: link.linkHash,
		anchorBlockHash: (await req.anchor.hash()).toString() as Hex,
		requiredNullifiers: claims.map((c) => word(c.input.nullifier)),
		siloedNoteHashes: outputs.map((o) => word(o.siloedHash)),
		exitMessageHashes: [],
	}
}
