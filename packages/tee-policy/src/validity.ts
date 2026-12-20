/**
 * S1: whether the enclave signs a transaction's validity, and the body it signs. Every value the body lists is derived
 * here from checked inputs, never taken from the request. Claims and ragequits are the kinds signed so far; a ragequit
 * never reaches the ASP module.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ValidityBodyV1 } from "@pp/bridge-spec/aztec/validity"
import { bindsOwner, spendNullifier } from "./binder"
import { type ClaimFlow, checkClaims } from "./claims"
import { checkConservation, type LabelledValue } from "./conservation"
import { type Constrained, markConstrained } from "./constrained"
import { ragequitMessageHash } from "./exits"
import { checkLink, type Link } from "./link"
import { siloedLabelledNote } from "./notes"
import type { CreatedNote, SpentNote, ValidityRequestV1 } from "./policy-signer"
import { checkProvenance } from "./provenance"
import { type ValidityRefusal, ValidityRefusedError } from "./refusals"

type Hex = `0x${string}`

const refuse = (code: ValidityRefusal): never => {
	throw new ValidityRefusedError(code)
}

const word = (v: bigint): Hex => new Fr(v).toString() as Hex

const U128_MAX = 2n ** 128n - 1n

/**
 * The `i`th output's siloed note hash. A value no note holds gets a negative stand-in no hash or other stand-in equals,
 * so conservation refuses it at its range check, in its order, rather than the hash throwing first.
 */
async function siloedOutput(o: CreatedNote, i: number, token: AztecAddress) {
	const flow = { label: o.label.toBigInt(), value: o.value }
	const note = { ...flow, owner: o.owner, randomness: o.randomness.toBigInt() }
	return { ...flow, siloedHash: o.value > U128_MAX ? -1n - BigInt(i) : await siloedLabelledNote(note, token) }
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
	if (req.kind === "claims") {
		if (req.claims.length === 0 || req.spends.length > 0 || req.exits.length > 0 || req.asp !== undefined) refuse("S1_KIND_PARTS")
	} else if (req.kind === "ragequit") {
		const exitsFit = req.exits.length > 0 && req.exits.every((e) => e.kind === "ragequit" && e.parts.length === 1)
		if (req.spends.length === 0 || req.claims.length > 0 || !exitsFit || req.asp !== undefined) refuse("S1_KIND_PARTS")
	} else refuse("S1_KIND_UNSIGNED")
}

/** Each spend's nullifier, once its binder and its provenance hold, spend by spend in order. */
async function spentNullifiers(req: ValidityRequestV1, link: Constrained<Link>): Promise<(LabelledValue & { nullifier: bigint })[]> {
	const op = { core: req.core, linkHash: link.linkHash, token: link.token }
	const anchor = markConstrained(req.anchor, "the anchor S1 binds, which every consumer proves under L1")
	const spent = []
	for (const s of req.spends) {
		if (!(await bindsOwner(s))) refuse("S1_BINDER")
		const unique = await checkProvenance(s, op, anchor)
		spent.push({ label: s.label.toBigInt(), value: s.value, nullifier: await spendNullifier(s.binder.nhkM, link.token, unique) })
	}
	return spent
}

/** A ragequit's spends share one owner, and its outputs are that owner's change. */
function checkRagequitOwner(spends: readonly SpentNote[], outputs: readonly CreatedNote[]): void {
	const owner = spends[0]!.owner.address
	if (!spends.every((s) => s.owner.address.equals(owner)) || !outputs.every((o) => o.owner.equals(owner))) refuse("S1_RAGEQUIT_OWNER")
}

/** The required nullifiers and the inputs conservation counts: claims' for a claims request, spends' for a ragequit. */
async function inputsOf(req: ValidityRequestV1, link: Constrained<Link>) {
	if (req.kind === "claims") {
		const claims = await checkClaims(req.claims, link)
		if (!mintsMatch(claims, req.outputs)) refuse("S1_CLAIM_OUTPUT")
		return claims.map((c) => c.input)
	}
	const spent = await spentNullifiers(req, link)
	checkRagequitOwner(req.spends, req.outputs)
	return spent
}

/**
 * The body of the S1 the enclave signs for `req`, once every check holds.
 * @throws ValidityRefusedError with the code of the first check that fails, in `VALIDITY_REFUSALS`' order
 */
export async function checkValidity(req: ValidityRequestV1): Promise<ValidityBodyV1> {
	checkKind(req)
	const link = await checkLink(req.core, req.proof, req.anchor)
	const inputs = await inputsOf(req, link)
	const outputs = await Promise.all(req.outputs.map((o, i) => siloedOutput(o, i, link.token)))
	const exits = req.exits.map((e) => e.parts.map((p) => ({ label: p.label.toBigInt(), value: p.amount })))
	checkConservation({ inputs, outputs, exits })
	return {
		kind: req.kind,
		linkHash: link.linkHash,
		anchorBlockHash: (await req.anchor.hash()).toString() as Hex,
		requiredNullifiers: inputs.map((i) => word(i.nullifier)),
		siloedNoteHashes: outputs.map((o) => word(o.siloedHash)),
		exitMessageHashes: req.exits.map((e) => ragequitMessageHash(req.core, e)),
	}
}
