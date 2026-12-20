import { MAX_PRIVATE_LOGS_PER_CALL } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { Capsule, type ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { encodeValidityPayloadV1, VALIDITY_FIELDS_PER_LOG } from "@pp/bridge-spec/aztec/da"
import { publishedValidityV1, type ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { SignedValidityV1 } from "@pp/tee-policy/policy-signer"
import type { Address, Hex, PublicClient } from "viem"
import { labelledTokenArtifact } from "../../artifacts"
import { callPayload } from "../payload"
import { fail } from "./errors"
import { registrationMessageOf } from "./tee-registry"

const isString = (v: unknown): v is string => typeof v === "string"
const isStrings = (v: unknown): v is Hex[] => Array.isArray(v) && v.every(isString)

/** A copy of `signed`'s wire fields, lists included; `undefined` for any other shape. */
function copied(signed: SignedValidityV1): SignedValidityV1 | undefined {
	const { requiredNullifiers: r, siloedNoteHashes: n, exitMessageHashes: e, signer, signature } = signed
	const { kind, linkHash, anchorBlockHash } = signed
	if (![r, n, e].every(isStrings) || ![kind, signer, signature, linkHash, anchorBlockHash].every(isString)) return undefined
	const lists = { requiredNullifiers: [...r], siloedNoteHashes: [...n], exitMessageHashes: [...e] }
	return { kind, linkHash, anchorBlockHash, ...lists, signer, signature }
}

/**
 * `signed` as `publishedValidityV1` publishes it, with leaf 0 until the registration is read, once the payload encodes
 * it; `undefined` for any other shape, a body or signature out of the wire format's ranges, or a signature that does
 * not recover to the signer it names.
 */
function publishable(signed: SignedValidityV1): { s1: ValidityV1; signer: Address } | undefined {
	try {
		const s = copied(signed)
		if (!s) return undefined
		const s1 = publishedValidityV1(s, 0n)
		// The transaction publishes what the payload encodes, so a body it refuses is refused here, by the same rule.
		encodeValidityPayloadV1(s1)
		return { s1, signer: s.signer.toLowerCase() as Address }
	} catch {
		return undefined
	}
}

/**
 * `signed` as the transaction publishes it (`publishedValidityV1`): the key its signature recovers, which must be the
 * signer it names, and that signer's registration leaf on `teeRegistry`, read on L1. The result is built from a copy, so
 * it is what was checked whatever the caller changes during the read.
 * @throws ValidityRequestError `S1_INVALID` for another shape, a body or signature out of the wire format's ranges, or
 *   another signer; `SIGNER_UNREGISTERED`; `NODE_INCONSISTENT` for a leaf index outside the L1→L2 tree (negative, or at
 *   or past 2^L1_TO_L2_MSG_TREE_HEIGHT); a failed L1 read throws as the reader does
 */
export async function publishedS1(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	signed: SignedValidityV1,
): Promise<ValidityV1> {
	const { s1, signer } = publishable(signed) ?? fail("S1_INVALID")
	const { index } = await registrationMessageOf(reader, teeRegistry, signer)
	return { ...s1, registrationLeafIndex: index }
}

/** `VALIDITY_PAYLOAD_CAPSULE` of `labelled_token/src/validity.nr`. */
export const VALIDITY_PAYLOAD_SLOT: Fr = sha256ToField([Buffer.from("PP_LABELLED_TOKEN::VALIDITY_PAYLOAD")])

/** `MAX_VALIDITY_PAYLOAD` of `pp_hash/src/validity_da.nr`: the capsule's `BoundedVec` holds this many fields. */
const MAX_VALIDITY_PAYLOAD = (MAX_PRIVATE_LOGS_PER_CALL - 1) * VALIDITY_FIELDS_PER_LOG

/**
 * The capsule `emit_validity` reads `s1` from: the payload's fields, zero-padded to the `BoundedVec`'s bound, then
 * its length.
 * @throws when `s1` encodes to more fields than the capsule holds
 */
export function validityCapsule(token: AztecAddress, s1: ValidityV1): Capsule {
	const payload = encodeValidityPayloadV1(s1)
	if (payload.length > MAX_VALIDITY_PAYLOAD)
		throw new Error(`an S1 of ${payload.length} fields outgrows the capsule's ${MAX_VALIDITY_PAYLOAD}`)
	const storage = [...payload, ...Array<bigint>(MAX_VALIDITY_PAYLOAD - payload.length).fill(0n)]
	return new Capsule(
		token,
		VALIDITY_PAYLOAD_SLOT,
		[...storage, BigInt(payload.length)].map((f) => new Fr(f)),
	)
}

/**
 * `payload` with `s1` published: its capsule, and an `emit_validity` call after the payload's own calls. Readers take
 * one S1 per transaction under the token's tag, so a payload publishes at most one.
 * @throws as `validityCapsule`
 */
export async function withS1(payload: ExecutionPayload, token: AztecAddress, s1: ValidityV1): Promise<ExecutionPayload> {
	const emit = await callPayload(labelledTokenArtifact, token, "emit_validity", [], [validityCapsule(token, s1)])
	return mergeExecutionPayloads([payload, emit])
}
