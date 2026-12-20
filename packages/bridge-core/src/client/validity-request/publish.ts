import { MAX_PRIVATE_LOGS_PER_CALL } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { type BlockHeader, Capsule, type ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { encodeValidityPayloadV1, VALIDITY_FIELDS_PER_LOG } from "@pp/bridge-spec/aztec/da"
import { publishedValidityV1, VALIDITY_LISTS, type ValidityBodyV1, type ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { SignedValidityV1, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { checkValidity } from "@pp/tee-policy/validity"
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

/** `s1`'s body is `body`, field by field and item by item, whatever the spelling of its words. */
function sameBody(s1: ValidityV1, body: ValidityBodyV1): boolean {
	const same = (a: string, b: string) => BigInt(a) === BigInt(b)
	if (s1.kind !== body.kind || !same(s1.linkHash, body.linkHash) || !same(s1.anchorBlockHash, body.anchorBlockHash)) return false
	return VALIDITY_LISTS.every(({ key: k }) => s1[k].length === body[k].length && s1[k].every((h, i) => same(h, body[k][i]!)))
}

/** `request` serialized in one synchronous step, so no later change of the caller's reaches it; `undefined` if it throws. */
function wireOf(request: ValidityRequestV1): string | undefined {
	try {
		return jsonStringify(request)
	} catch {
		return undefined
	}
}

/** The body the shared policy signs for the request `wire` carries, parsed as the enclave parses it; `undefined` when it refuses it. */
const bodyFor = (wire: string): Promise<ValidityBodyV1 | undefined> =>
	ValidityRequestV1Schema.parseAsync(JSON.parse(wire))
		.then(checkValidity)
		.catch(() => undefined)

/**
 * `signed` as the transaction publishes it (`publishedValidityV1`): the key its signature recovers, which must be the
 * signer it names, and that signer's registration leaf on `teeRegistry`, read on L1. Its body must be the one the
 * shared policy signs for `request`, the request it answers: a valid S1 for another request would publish lists the
 * transaction does not make. The result and the request are copied before the first await, so what is checked is
 * what was given, whatever the caller changes during the reads.
 * @throws ValidityRequestError `S1_INVALID` for another shape, a body or signature out of the wire format's ranges,
 *   another signer, or another body than `request`'s; `SIGNER_UNREGISTERED`; `NODE_INCONSISTENT` for a leaf index outside the L1→L2 tree (negative, or at
 *   or past 2^L1_TO_L2_MSG_TREE_HEIGHT); a failed L1 read throws as the reader does
 */
export async function publishedS1(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	signed: SignedValidityV1,
	request: ValidityRequestV1,
): Promise<ValidityV1> {
	const { s1, signer } = publishable(signed) ?? fail("S1_INVALID")
	const wire = wireOf(request) ?? fail("S1_INVALID")
	const body = (await bodyFor(wire)) ?? fail("S1_INVALID")
	if (!sameBody(s1, body)) return fail("S1_INVALID")
	const { index } = await registrationMessageOf(reader, teeRegistry, signer)
	return { ...s1, registrationLeafIndex: index }
}

/** `VALIDITY_PAYLOAD_CAPSULE` of `labelled_token/src/validity.nr`. */
export const VALIDITY_PAYLOAD_SLOT: Fr = sha256ToField([Buffer.from("PP_LABELLED_TOKEN::VALIDITY_PAYLOAD")])

/**
 * `VALIDITY_ANCHOR_CAPSULE` of `labelled_token/src/validity.nr`: the number of the block an S1 is anchored at. The token
 * proves the header at that number against the transaction's own archive and publishes the S1 only if that header
 * hashes to its `anchorBlockHash`.
 */
export const VALIDITY_ANCHOR_SLOT: Fr = sha256ToField([Buffer.from("PP_LABELLED_TOKEN::VALIDITY_ANCHOR")])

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
 * `payload` with `s1` published: its payload capsule, the number of `anchor` in the anchor capsule, and an
 * `emit_validity` call after the payload's own calls. `anchor` is the header `s1` was requested at, so the number the
 * token proves is that of the block `s1` names. `payload`, `s1` and `anchor` are read once, before the first await,
 * and `anchor` is hashed afresh from a copy. Readers take one S1 per transaction under the token's tag, so a payload
 * publishes at most one.
 * @throws as `validityCapsule`; when `anchor` does not hash to `s1`'s `anchorBlockHash`; when `payload` already
 *   carries a validity capsule for `token`, which the token would read in place of these
 */
export async function withS1(
	payload: ExecutionPayload,
	token: AztecAddress,
	s1: ValidityV1,
	anchor: BlockHeader,
): Promise<ExecutionPayload> {
	const reserved = (c: Capsule) =>
		c.contractAddress.equals(token) && (c.storageSlot.equals(VALIDITY_PAYLOAD_SLOT) || c.storageSlot.equals(VALIDITY_ANCHOR_SLOT))
	const own = mergeExecutionPayloads([payload])
	if (own.capsules.some(reserved)) throw new Error("the payload already carries an S1 for this token")
	const published = validityCapsule(token, s1)
	const named = BigInt(s1.anchorBlockHash)
	const header = anchor.clone()
	if ((await header.hash()).toBigInt() !== named) throw new Error("the anchor header is not the S1's anchor")
	const number = new Capsule(token, VALIDITY_ANCHOR_SLOT, [new Fr(header.getBlockNumber())])
	const emit = await callPayload(labelledTokenArtifact, token, "emit_validity", [], [published, number])
	return mergeExecutionPayloads([own, emit])
}
