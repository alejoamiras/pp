import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import { sha256 } from "@noble/hashes/sha2"
import type { Address, Hex } from "viem"
import { BN254_P, bytes32, bytesToBigInt, concat, SpecRangeError, toHex } from "../fields"

/** `pp.bridge.validity.v1` read as a big-endian integer; normative as hex, like `TAGS`. */
export const VALIDITY_V1: Hex = "0x000000000000000000000070702e6272696467652e76616c69646974792e7631"
export const VALIDITY_V1_ASCII = "pp.bridge.validity.v1"

/**
 * What one validity signature (S1) covers for one transaction and token: the deployment's `linkHash`, the anchor
 * block, and three lists of field elements: the nullifiers the transaction must emit (at least one), the siloed note
 * hashes of its outputs and the hashes of its L2→L1 exit messages. Each list is bounded by Aztec's per-tx maximum.
 */
export type ValidityBodyV1 = {
	linkHash: Hex
	anchorBlockHash: Hex
	requiredNullifiers: readonly Hex[]
	siloedNoteHashes: readonly Hex[]
	exitMessageHashes: readonly Hex[]
}

/**
 * A published S1: the body, the enclave key that signed it (an L1 address), the L1→L2 tree index of that key's
 * registration message and the 65-byte `r ‖ s ‖ v` signature over `validityDigestV1(body)`. The signature covers
 * the body only: a reader recovers the signer and proves its registration, and uses `signer` and
 * `registrationLeafIndex` only to find that proof.
 */
export type ValidityV1 = ValidityBodyV1 & { signer: Address; registrationLeafIndex: bigint; signature: Hex }

/** Each list's bounds, in the order the digest and the DA payload take them. */
export const VALIDITY_LISTS = [
	{ key: "requiredNullifiers", min: 1, max: MAX_NULLIFIERS_PER_TX },
	{ key: "siloedNoteHashes", min: 0, max: MAX_NOTE_HASHES_PER_TX },
	{ key: "exitMessageHashes", min: 0, max: MAX_L2_TO_L1_MSGS_PER_TX },
] as const

/** A 32-byte field element, or `FieldOutOfRange` naming `field`. */
export function fieldBytes(v: Hex, field: string): Uint8Array {
	const b = bytes32(v, field)
	if (bytesToBigInt(b) >= BN254_P) throw new SpecRangeError("FieldOutOfRange", field, v)
	return b
}

/** Checks a list's length against its bounds and each item against the field. */
export function validityList(b: ValidityBodyV1, l: (typeof VALIDITY_LISTS)[number]): Uint8Array[] {
	const items = b[l.key]
	if (!Array.isArray(items) || items.length < l.min || items.length > l.max)
		throw new SpecRangeError("LengthOutOfRange", l.key, String(Array.isArray(items) ? items.length : items))
	return items.map((v, i) => fieldBytes(v, `${l.key}[${i}]`))
}

/**
 * The 192-byte preimage `abi.encode(VALIDITY_V1, linkHash, anchorBlockHash, H(requiredNullifiers),
 * H(siloedNoteHashes), H(exitMessageHashes))`, where `H` is the `sha256` of the list's 32-byte words in order (an
 * empty list hashes the empty string). `linkHash` is a full `sha256`; every other word is a field element.
 */
export function validityPreimageV1(b: ValidityBodyV1): Uint8Array {
	return concat([
		bytes32(VALIDITY_V1, "tag"),
		bytes32(b.linkHash, "linkHash"),
		fieldBytes(b.anchorBlockHash, "anchorBlockHash"),
		...VALIDITY_LISTS.map((l) => sha256(concat(validityList(b, l)))),
	])
}

/** The digest an enclave signs for one transaction: the full `sha256` of the preimage, signed raw like S2. */
export const validityDigestV1 = (b: ValidityBodyV1): Hex => toHex(sha256(validityPreimageV1(b)))
