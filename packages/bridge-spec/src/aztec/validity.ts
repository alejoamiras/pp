import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import { sha256 } from "@noble/hashes/sha2"
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { recoverPublicKey } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { invert, mod } from "@noble/curves/abstract/modular"
import { secp256k1 } from "@noble/curves/secp256k1"
import type { Address, Hex } from "viem"
import { BN254_P, bytes32, bytesToBigInt, concat, hexBytes, SpecRangeError, toHex, word } from "../fields"
import { SPEND_WINDOW } from "../spend-window"

export { SPEND_WINDOW }

/** `pp.bridge.validity.v1` read as a big-endian integer; normative as hex, like `TAGS`. */
export const VALIDITY_V1: Hex = "0x000000000000000000000070702e6272696467652e76616c69646974792e7631"
export const VALIDITY_V1_ASCII = "pp.bridge.validity.v1"

/**
 * The kinds of protected transaction an S1 covers, each one word in the digest and the payload. A transaction is of one
 * kind: claims only, screened (transfers and screened exits), or ragequit only.
 */
export const VALIDITY_KINDS = { screened: 1n, ragequit: 2n, claims: 3n } as const
export type ValidityKind = keyof typeof VALIDITY_KINDS

/**
 * Whether an S1 of `kind` anchored at `anchorTimestamp` is spent by a transaction landing at `txTimestamp`: only a
 * screened S1 expires, and the bound is inclusive, as the protocol checks `expiration_timestamp >= block timestamp`.
 */
export const validityExpiredV1 = (kind: ValidityKind, anchorTimestamp: bigint, txTimestamp: bigint): boolean =>
	kind === "screened" && txTimestamp > anchorTimestamp + SPEND_WINDOW

/** `kind`'s word, or `FieldOutOfRange` naming `kind`. */
export function validityKindWord(kind: ValidityKind): bigint {
	const w = typeof kind === "string" && Object.hasOwn(VALIDITY_KINDS, kind) ? VALIDITY_KINDS[kind] : undefined
	if (w === undefined) throw new SpecRangeError("FieldOutOfRange", "kind")
	return w
}

/**
 * What one validity signature (S1) covers for one transaction and token: its kind, the deployment's `linkHash`, the
 * anchor block, and three lists of field elements: the nullifiers the transaction must emit (at least one), the siloed
 * note hashes of its outputs and the hashes of its L2→L1 exit messages. Each list is bounded by Aztec's per-tx maximum.
 */
export type ValidityBodyV1 = {
	kind: ValidityKind
	linkHash: Hex
	anchorBlockHash: Hex
	requiredNullifiers: readonly Hex[]
	siloedNoteHashes: readonly Hex[]
	exitMessageHashes: readonly Hex[]
}

/**
 * A published S1: the body, the 64-byte secp256k1 key `x ‖ y` that signed it, the L1→L2 tree index of that key's
 * registration message and the 65-byte `r ‖ s ‖ v` signature over `validityDigestV1(body)`. The signature covers the
 * body only: a reader verifies `r ‖ s` under `signerKey`, then proves `signerKey`'s registration with a witness of its
 * own. `registrationLeafIndex` is unsigned and only locates that registration for a reader that cannot search the
 * tree; no reader trusts it.
 */
export type ValidityV1 = ValidityBodyV1 & { signerKey: Hex; registrationLeafIndex: bigint; signature: Hex }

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
 * The 224-byte preimage `abi.encode(VALIDITY_V1, kind, linkHash, anchorBlockHash, H(requiredNullifiers),
 * H(siloedNoteHashes), H(exitMessageHashes))`, where `kind` is its `VALIDITY_KINDS` word and `H` is the `sha256` of the
 * list's 32-byte words in order (an empty list hashes the empty string). `linkHash` is a full `sha256`; every other
 * word is a field element.
 */
export function validityPreimageV1(b: ValidityBodyV1): Uint8Array {
	return concat([
		bytes32(VALIDITY_V1, "tag"),
		word(validityKindWord(b.kind)),
		bytes32(b.linkHash, "linkHash"),
		fieldBytes(b.anchorBlockHash, "anchorBlockHash"),
		...VALIDITY_LISTS.map((l) => sha256(concat(validityList(b, l)))),
	])
}

/** The digest an enclave signs for one transaction: the full `sha256` of the preimage, signed raw like S2. */
export const validityDigestV1 = (b: ValidityBodyV1): Hex => toHex(sha256(validityPreimageV1(b)))

const SIGNATURE = /^0x[0-9a-f]{128}(1b|1c)$/i
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

/**
 * `r` and `s` of a signature in the one form every S1 reader takes: 65 bytes `r ‖ s ‖ v`, `r` and `s` in [1, n),
 * `s ≤ n/2`, and `v` 27 or 28. Readers verify `r ‖ s` under the published key and never recover it, so `v` is
 * checked for range only.
 */
export function canonicalSignatureV1(signature: string): { r: bigint; s: bigint } | undefined {
	if (!SIGNATURE.test(signature)) return undefined
	const r = BigInt(`0x${signature.slice(2, 66)}`)
	const s = BigInt(`0x${signature.slice(66, 130)}`)
	return r > 0n && r < SECP256K1_N && s > 0n && s <= SECP256K1_N / 2n ? { r, s } : undefined
}

/**
 * Whether `r ‖ s` verifies over `digest` under the uncompressed key `signerKey` (`x ‖ y`) as every S1 reader verifies:
 * ECDSA with low `s`, and the point it rebuilds has `x` exactly `r`. ECDSA alone compares `R.x mod n`, which also
 * takes `R.x = r + n`; Noir's verifier refuses that, so this does too. False for a key off the curve or a digest that
 * is not 32 bytes.
 */
export function signatureVerifiesV1(digest: Hex, rs: { r: bigint; s: bigint }, signerKey: Hex): boolean {
	const n = secp256k1.CURVE.n
	const message = hexBytes(digest, 32)
	if (message === undefined) return false
	try {
		const key = secp256k1.ProjectivePoint.fromHex(`04${signerKey.slice(2)}`)
		const sig = new secp256k1.Signature(rs.r, rs.s)
		if (!secp256k1.verify(sig, message, key.toRawBytes(false), { lowS: true, prehash: false })) return false
		const w = invert(rs.s, n)
		const point = secp256k1.ProjectivePoint.BASE.multiplyAndAddUnsafe(key, mod(BigInt(digest) * w, n), mod(rs.r * w, n))
		return point !== undefined && point.toAffine().x === rs.r
	} catch {
		return false
	}
}

/**
 * The S1 to publish from a signed body: the key that `signature` recovers to over the body's digest, in place of the
 * signer's address, and the registration index the publisher found for it. Only the publisher recovers, to learn the
 * key from the enclave's answer; readers verify under the key it publishes. Recovery goes through
 * `@aztec-labs/foundation` because the enclave loads this module and ships no `viem`.
 * @throws SpecRangeError `IndexOutOfRange` for an index outside [0, 2^64), the body's own code for a body the digest
 * refuses, and `InvalidSignature` when the signature is not in the canonical form or does not recover to `signer`
 */
export function publishedValidityV1(
	signed: ValidityBodyV1 & { signer: Address; signature: Hex },
	registrationLeafIndex: bigint,
): ValidityV1 {
	const { signer, signature, ...body } = signed
	if (typeof registrationLeafIndex !== "bigint" || registrationLeafIndex < 0n || registrationLeafIndex >= 1n << 64n)
		throw new SpecRangeError("IndexOutOfRange", "registrationLeafIndex", String(registrationLeafIndex))
	const digest = validityDigestV1(body)
	let key: Buffer | undefined
	try {
		if (canonicalSignatureV1(signature))
			key = recoverPublicKey(Buffer32.fromString(digest), Signature.fromString(signature)).subarray(1)
	} catch {}
	if (key === undefined || `0x${keccak256(key).subarray(12).toString("hex")}` !== signer.toLowerCase())
		throw new SpecRangeError("InvalidSignature", "signature")
	return { ...body, signerKey: `0x${key.toString("hex")}`, registrationLeafIndex, signature }
}
