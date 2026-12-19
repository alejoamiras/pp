/**
 * The client half of the enclave's request envelope, for a wallet or a page: RFC 9180 base mode with
 * DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-128-GCM. A request travels as `enc (65 bytes) ‖ ciphertext+tag`
 * under the AAD `oxide-tee/v1/req`. The response key is the request context's 16-byte export under
 * `oxide-tee/v1/response`, and a response travels as `nonce (12 bytes) ‖ ciphertext+tag` under the AAD
 * `oxide-tee/v1/resp`. `@pp/tee-enclave` keeps its own copy of these constants, and its parity test opens what this
 * seals and seals what this opens, so the two cannot drift apart unnoticed.
 */
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256, OpenError } from "@hpke/core"

const utf8 = (s: string) => new TextEncoder().encode(s)
const REQUEST_AAD = utf8("oxide-tee/v1/req")
const RESPONSE_EXPORT_LABEL = utf8("oxide-tee/v1/response")
const RESPONSE_AAD = utf8("oxide-tee/v1/resp")
const ENC_BYTES = 65
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** The length of the key that opens a request's response: AES-128. */
export const RESPONSE_KEY_BYTES = 16

/** A P-256 public key as its big-endian affine coordinates, 32 bytes each, as the enclave registry stores it. */
export type P256Point = { x: Uint8Array; y: Uint8Array }

/** What a sealed request yields: the bytes to send, and the key that alone opens its response. */
export type SealedRequest = { payload: Uint8Array; responseKey: Uint8Array }

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() })

// A fresh ArrayBuffer of exactly `bytes`. Not `bytes.slice().buffer`: a Node Buffer's slice is a view of its backing
// store, so that would hand the cipher the whole store.
function buffer(bytes: Uint8Array): ArrayBuffer {
	const out = new Uint8Array(bytes.byteLength)
	out.set(bytes)
	return out.buffer
}

/**
 * Seals `plaintext` to `recipient` under a fresh ephemeral key.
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
