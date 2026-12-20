/**
 * The envelope's suite and labels, shared by the sender (`index.ts`) and the test recipient (`testing.ts`) so the two
 * halves cannot differ; `@pp/tee-enclave` keeps its own copy, which its parity test holds to these.
 */
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core"

const utf8 = (s: string) => new TextEncoder().encode(s)
export const REQUEST_AAD = utf8("oxide-tee/v1/req")
export const RESPONSE_EXPORT_LABEL = utf8("oxide-tee/v1/response")
export const RESPONSE_AAD = utf8("oxide-tee/v1/resp")
export const ENC_BYTES = 65
export const NONCE_BYTES = 12
export const TAG_BYTES = 16
/** The length of the key that opens a request's response: AES-128. */
export const RESPONSE_KEY_BYTES = 16

export const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() })

// A fresh ArrayBuffer of exactly `bytes`. Not `bytes.slice().buffer`: a Node Buffer's slice is a view of its backing
// store, so that would hand the cipher the whole store.
export function buffer(bytes: Uint8Array): ArrayBuffer {
	const out = new Uint8Array(bytes.byteLength)
	out.set(bytes)
	return out.buffer
}
