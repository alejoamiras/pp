import { MAX_PRIVATE_LOGS_PER_CALL } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { type BlockHeader, Capsule, type ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { decodeValidityPayloadV1, encodeValidityPayloadV1, VALIDITY_FIELDS_PER_LOG } from "@pp/bridge-spec/aztec/da"
import { publishedValidityV1, VALIDITY_LISTS, type ValidityBodyV1, type ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import type { SignedValidityV1, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { s1Signer } from "@pp/tee-policy/s1"
import { checkValidity } from "@pp/tee-policy/validity"
import type { Address, Hex, PublicClient } from "viem"
import { labelledTokenArtifact } from "../../artifacts"
import { callPayload } from "../payload"
import { holdsLeaf } from "./anchor"
import { fail } from "./errors"
import { isLeafIndex, WORD } from "./ranges"
import { type SignerLeaf, signerRegistration } from "./tee-registry"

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

const isWord = (v: unknown): v is string => typeof v === "string" && WORD.test(v)
/** `a` and `b` are one 32-byte word, whatever their spelling; false when either is not a word. */
const same = (a: unknown, b: unknown): boolean => isWord(a) && isWord(b) && BigInt(a) === BigInt(b)
/** `a` and `b` are the same words in the same order; false when either is not a list of words. */
const sameList = (a: unknown, b: unknown): boolean =>
	Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((h, i) => same(h, b[i]))

/** `s1`'s body is `body`, field by field and item by item, whatever the spelling of its words. */
function sameBody(s1: ValidityV1, body: ValidityBodyV1): boolean {
	if (s1.kind !== body.kind || !same(s1.linkHash, body.linkHash) || !same(s1.anchorBlockHash, body.anchorBlockHash)) return false
	return VALIDITY_LISTS.every(({ key: k }) => sameList(s1[k], body[k]))
}

/** `request` serialized in one synchronous step, so no later change of the caller's reaches it; `undefined` if it throws. */
function wireOf(request: ValidityRequestV1): string | undefined {
	try {
		return jsonStringify(request)
	} catch {
		return undefined
	}
}

/**
 * The request `wire` carries, parsed as the enclave parses it, and the body the shared policy signs for it; `undefined`
 * when either refuses it.
 */
const checkedFor = (wire: string): Promise<{ request: ValidityRequestV1; body: ValidityBodyV1 } | undefined> =>
	ValidityRequestV1Schema.parseAsync(JSON.parse(wire))
		.then(async (request) => ({ request, body: await checkValidity(request) }))
		.catch(() => undefined)

/** A copy of `leaf`; `undefined` for any other shape, or an index outside the L1→L2 tree. */
const leafOf = (leaf: SignerLeaf): SignerLeaf | undefined =>
	typeof leaf?.tee === "string" && typeof leaf.index === "bigint" && isLeafIndex(leaf.index)
		? { tee: leaf.tee, index: leaf.index }
		: undefined

/** `s1`, signed by `signer`, at `leaf`'s index, once `signer` is the enclave `leaf` was read for. */
function withLeaf(s1: ValidityV1, signer: Address, leaf: SignerLeaf): ValidityV1 {
	if (signer !== leaf.tee.toLowerCase()) return fail("S1_INVALID")
	return { ...s1, registrationLeafIndex: leaf.index }
}

/**
 * `signed` as the transaction publishes it (`publishedValidityV1`): the key its signature recovers, which must be the
 * signer it names and the enclave `leaf` was read for, at `leaf`'s index (`signerInAnchor`). Its body must be the one
 * the shared policy signs for `request`, the request it answers: a valid S1 for another request would publish lists the
 * transaction does not make. The result, the leaf and the request are copied before the first await, so what is
 * checked is what was given, whatever the caller changes meanwhile.
 * @throws ValidityRequestError `S1_INVALID` for another shape, a body or signature out of the wire format's ranges,
 *   another signer than it names or than `leaf`'s, or another body than `request`'s
 */
export async function publishedS1(leaf: SignerLeaf, signed: SignedValidityV1, request: ValidityRequestV1): Promise<ValidityV1> {
	const { s1, signer } = publishable(signed) ?? fail("S1_INVALID")
	const at = leafOf(leaf) ?? fail("S1_INVALID")
	const wire = wireOf(request) ?? fail("S1_INVALID")
	const { body } = (await checkedFor(wire)) ?? fail("S1_INVALID")
	if (!sameBody(s1, body)) return fail("S1_INVALID")
	return withLeaf(s1, signer, at)
}

/** What the page asked the enclave to sign for a spend whose request only the wallet holds. */
export type SpendS1Expectation = {
	kind: "ragequit" | "screened"
	/** The enclave's L1 address the request was sealed to. */
	tee: Address
	linkHash: Hex
	/** The hash of the block the wallet built the spend at. */
	anchorHash: Hex
	/** The exits' L2→L1 message hashes, in the order of the spend's exits; none for a screened transfer. */
	exitMessageHashes: readonly Hex[]
}

/** `s1`, signed by `signer`, is the enclave's answer to what `expect` names. */
function answers(s1: ValidityV1, signer: Address, expect: SpendS1Expectation): boolean {
	if (typeof expect.tee !== "string" || signer !== expect.tee.toLowerCase() || s1.kind !== expect.kind) return false
	return (
		same(s1.linkHash, expect.linkHash) &&
		same(s1.anchorBlockHash, expect.anchorHash) &&
		sameList(s1.exitMessageHashes, expect.exitMessageHashes)
	)
}

/**
 * `signed` as the transaction publishes it, for a page that holds no request: the wallet built and sealed it
 * (`sealSpendRequest`). Its signature must recover to the signer it names, which must be `expect.tee` and the enclave
 * `leaf` was read for, and its kind, link, anchor and exit message hashes must be `expect`'s; the lists of spent and
 * created notes are the wallet's to check at the send. It is published at `leaf`'s index (`signerInAnchor`).
 * @throws ValidityRequestError `S1_INVALID` for another shape, a body or signature out of the wire format's ranges,
 *   another signer, or another kind, link, anchor or exit
 */
export async function publishedSpendS1(leaf: SignerLeaf, signed: SignedValidityV1, expect: SpendS1Expectation): Promise<ValidityV1> {
	const { s1, signer } = publishable(signed) ?? fail("S1_INVALID")
	if (!answers(s1, signer, expect)) return fail("S1_INVALID")
	return withLeaf(s1, signer, leafOf(leaf) ?? fail("S1_INVALID"))
}

/** A copy of `s1` in the wire format's one spelling; `undefined` for a record the payload encoding refuses. */
function canonical(s1: ValidityV1): ValidityV1 | undefined {
	try {
		return decodeValidityPayloadV1(encodeValidityPayloadV1(s1))
	} catch {
		return undefined
	}
}

/**
 * Checks an S1 a payload carries (`validityFromCapsule`) against the request the wallet sealed: `s1Signer` verifies it,
 * and its key's address is `expectedTee`; the key's registration message on `teeRegistry`, read on L1, is the
 * `register_signer` leaf of that key for `request.core` at the index the S1 names, and `request.anchor`'s L1→L2 tree
 * holds it, so a recipient's wallet can find the key; its body is the one the shared policy signs for `request`. `s1` and
 * `request` are copied before the first await.
 * @throws ValidityRequestError `S1_INVALID` for a record out of the wire format's ranges, a signature that does not
 *   verify, another signer, another leaf index or another body, or a request the policy refuses;
 *   `SIGNER_UNREGISTERED` for no message or one of another key or link; `SIGNER_NOT_IN_ANCHOR` for a registration at or
 *   past the anchor tree's next leaf; `NODE_INCONSISTENT` as `signerRegistration`; a failed L1 read throws as the reader
 *   does
 */
export async function checkPublishedS1(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	expectedTee: Address,
	s1: ValidityV1,
	request: ValidityRequestV1,
): Promise<void> {
	const given = canonical(s1) ?? fail("S1_INVALID")
	const wire = wireOf(request) ?? fail("S1_INVALID")
	const signer = s1Signer(given) ?? fail("S1_INVALID")
	if (typeof expectedTee !== "string" || signer.address !== expectedTee.toLowerCase()) return fail("S1_INVALID")
	const checked = (await checkedFor(wire)) ?? fail("S1_INVALID")
	const { index } = await signerRegistration(reader, teeRegistry, checked.request.core, signer)
	if (!holdsLeaf(checked.request.anchor, index)) return fail("SIGNER_NOT_IN_ANCHOR")
	if (index !== given.registrationLeafIndex || !sameBody(given, checked.body)) return fail("S1_INVALID")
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
 * The S1 a validity capsule's `data` carries, in the one layout `validityCapsule` writes: exactly `MAX_VALIDITY_PAYLOAD`
 * fields then their length, from 1 to `MAX_VALIDITY_PAYLOAD`, every field past that length zero, and the fields within
 * it one payload `decodeValidityPayloadV1` takes; `undefined` for anything else.
 */
export function validityFromCapsule(data: readonly Fr[]): ValidityV1 | undefined {
	try {
		if (data.length !== MAX_VALIDITY_PAYLOAD + 1) return undefined
		const fields = data.map((f) => f.toBigInt())
		const length = fields[MAX_VALIDITY_PAYLOAD]!
		if (length < 1n || length > BigInt(MAX_VALIDITY_PAYLOAD)) return undefined
		const payload = fields.slice(0, Number(length))
		if (fields.slice(payload.length, MAX_VALIDITY_PAYLOAD).some((f) => f !== 0n)) return undefined
		return decodeValidityPayloadV1(payload)
	} catch {
		return undefined
	}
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
