/**
 * The client half of the enclave's request envelope, for a wallet or a page: RFC 9180 base mode with
 * DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM. A request travels as `enc (65 bytes) ‖ ciphertext+tag`
 * under the AAD `pp.bridge.v1/req`. The response key is the request context's 16-byte export under
 * `pp.bridge.v1/response`, and a response travels as `nonce (12 bytes) ‖ ciphertext+tag` under the AAD
 * `pp.bridge.v1/resp`. `@pp/tee-enclave` keeps its own copy of these constants, and its parity test opens what this
 * seals and seals what this opens, so the two cannot drift apart unnoticed.
 */
import { OpenError } from "@hpke/core"
import {
	buffer,
	ENC_BYTES,
	NONCE_BYTES,
	REQUEST_AAD,
	RESPONSE_AAD,
	RESPONSE_EXPORT_LABEL,
	RESPONSE_KEY_BYTES,
	suite,
	TAG_BYTES,
} from "./envelope"

export { RESPONSE_KEY_BYTES }

/**
 * What the test recipient's `openRequest` and `sealResponse` carry in their bodies, so a bundle that holds either one
 * holds this string and a page's build can be checked for it. Nothing in this module uses it, so a bundle of the client
 * half drops it.
 */
export const TEST_RECIPIENT_MARK = "pp-test-recipient:tests-only"

/** A P-256 public key as its big-endian affine coordinates, 32 bytes each, as the enclave registry stores it. */
export type P256Point = { x: Uint8Array; y: Uint8Array }

/** What a sealed request yields: the bytes to send, and the key that alone opens its response. */
export type SealedRequest = { payload: Uint8Array; responseKey: Uint8Array }

const KIB = 1024
const MIB = 1024 * KIB

/**
 * The plaintext lengths a `signValidity` request is padded to, smallest first: a floor that holds every claims request
 * and, at the sizes measured on the local stack, every ragequit chunk and every spend of up to four notes; then powers
 * of two; then the enclave's cap on the method (`VALIDITY_REQUEST_MAX_BYTES`, which a test of `@pp/tee-enclave` pins
 * to the last). A larger request shows the host its larger bucket.
 */
export const VALIDITY_REQUEST_BUCKETS: readonly number[] = [256 * KIB, 512 * KIB, MIB, 2 * MIB, 4 * MIB, (13 * MIB) / 2]

/**
 * `plaintext`, a `signValidity` request's JSON, followed by spaces up to the smallest bucket that holds it, so that its
 * sealed length tells the host only the bucket. JSON allows the trailing spaces and the enclave counts no space as
 * structure. A plaintext past the last bucket comes back as it is: the enclave refuses it at any padding.
 */
export function padValidityRequest(plaintext: Uint8Array): Uint8Array {
	const size = VALIDITY_REQUEST_BUCKETS.find((b) => b >= plaintext.length)
	if (size === undefined) return plaintext
	const padded = new Uint8Array(size).fill(0x20)
	padded.set(plaintext)
	return padded
}

/**
 * Seals `plaintext` to `recipient` under a fresh ephemeral key, byte for byte: a `signValidity` request goes through
 * `padValidityRequest` first.
 * @throws when either coordinate is not 32 bytes, or the point is not on P-256 (the KEM refuses to import it)
 */
export async function sealRequest(recipient: P256Point, plaintext: Uint8Array): Promise<SealedRequest> {
	if (recipient.x.length !== 32 || recipient.y.length !== 32) throw new Error("a P-256 coordinate is 32 bytes")
	const key = await suite.kem.deserializePublicKey(buffer(new Uint8Array([4, ...recipient.x, ...recipient.y])))
	const sender = await suite.createSenderContext({ recipientPublicKey: key })
	const ciphertext = new Uint8Array(await sender.seal(buffer(plaintext), buffer(REQUEST_AAD)))
	const enc = new Uint8Array(sender.enc)
	if (enc.length !== ENC_BYTES) throw new Error(`the KEM's encapsulation is ${enc.length} bytes, not ${ENC_BYTES}`)
	const responseKey = new Uint8Array(await sender.export(buffer(RESPONSE_EXPORT_LABEL), RESPONSE_KEY_BYTES))
	return { payload: new Uint8Array([...enc, ...ciphertext]), responseKey }
}

/**
 * Opens a response to a request sealed by `sealRequest`, with that request's `responseKey`.
 * @throws Error when `responseKey` is not 16 bytes
 * @throws OpenError when the response is shorter than a nonce and a tag, or does not open under the key
 */
export async function openResponse(responseKey: Uint8Array, response: Uint8Array): Promise<Uint8Array> {
	if (responseKey.length !== RESPONSE_KEY_BYTES) throw new Error(`a response key is ${RESPONSE_KEY_BYTES} bytes`)
	if (response.length < NONCE_BYTES + TAG_BYTES) throw new OpenError("the response is shorter than a nonce and a tag")
	const aead = suite.aead.createEncryptionContext(buffer(responseKey))
	try {
		const nonce = buffer(response.subarray(0, NONCE_BYTES))
		return new Uint8Array(await aead.open(nonce, buffer(response.subarray(NONCE_BYTES)), buffer(RESPONSE_AAD)))
	} catch (err) {
		// The bare AEAD context rejects with WebCrypto's DOMException, not the OpenError a context's open() raises.
		throw new OpenError(err)
	}
}

export { OpenError }
