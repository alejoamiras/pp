/**
 * The enclave's half of the envelope, for a test that stands in for an enclave whose private key it holds. A wallet or
 * a page never bundles it: only end-to-end specs, `@pp/tee-enclave`'s parity test and this package's own tests may
 * import it.
 */
import { OpenError } from "@hpke/core"
import { buffer, ENC_BYTES, NONCE_BYTES, REQUEST_AAD, RESPONSE_AAD, RESPONSE_EXPORT_LABEL, RESPONSE_KEY_BYTES, suite } from "./envelope"
import { type P256Point, TEST_RECIPIENT_MARK } from "./index"

/** A recipient key pair: the point an enclave registry would hold, and the private key only the test keeps. */
export type TestRecipient = { point: P256Point; privateKey: CryptoKey }

/** What a recipient reads from a request: its plaintext, and the key its response must be sealed under. */
export type OpenedRequest = { plaintext: Uint8Array; responseKey: Uint8Array }

/** A fresh P-256 recipient. */
export async function testRecipient(): Promise<TestRecipient> {
	const pair = await suite.kem.generateKeyPair()
	const sec1 = new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey))
	return { point: { x: sec1.slice(1, 33), y: sec1.slice(33, 65) }, privateKey: pair.privateKey }
}

/**
 * Opens a request sealed to `recipient` by `sealRequest`.
 * @throws OpenError when the payload is shorter than an encapsulation, or does not open under the recipient's key
 */
export async function openRequest(recipient: TestRecipient, payload: Uint8Array): Promise<OpenedRequest> {
	if (payload.length < ENC_BYTES) throw new OpenError(`${TEST_RECIPIENT_MARK}: the payload is shorter than an encapsulation`)
	const ctx = await suite.createRecipientContext({ recipientKey: recipient.privateKey, enc: buffer(payload.subarray(0, ENC_BYTES)) })
	const plaintext = new Uint8Array(await ctx.open(buffer(payload.subarray(ENC_BYTES)), buffer(REQUEST_AAD)))
	const responseKey = new Uint8Array(await ctx.export(buffer(RESPONSE_EXPORT_LABEL), RESPONSE_KEY_BYTES))
	return { plaintext, responseKey }
}

/** Seals a response under a request's `responseKey`, as `nonce ‖ ciphertext+tag` with a fresh nonce. */
export async function sealResponse(responseKey: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
	if (responseKey.length !== RESPONSE_KEY_BYTES) throw new Error(`${TEST_RECIPIENT_MARK}: a response key is ${RESPONSE_KEY_BYTES} bytes`)
	const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
	const aead = suite.aead.createEncryptionContext(buffer(responseKey))
	return new Uint8Array([...nonce, ...new Uint8Array(await aead.seal(buffer(nonce), buffer(plaintext), buffer(RESPONSE_AAD)))])
}
