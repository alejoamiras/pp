import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core"
import { describe, expect, it } from "vitest"
import { OpenError, openResponse, RESPONSE_KEY_BYTES, sealRequest } from "./index"

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() })
const utf8 = (s: string) => new TextEncoder().encode(s)

/** A recipient as the enclave holds one: a key pair, and its public key as registry coordinates. */
async function recipient() {
	const pair = await suite.kem.generateKeyPair()
	const sec1 = new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey))
	return { pair, point: { x: sec1.slice(1, 33), y: sec1.slice(33, 65) } }
}

describe("sealRequest and openResponse", () => {
	it("seals a request the recipient opens, and opens the response sealed under the exported key", async () => {
		const { pair, point } = await recipient()
		const plaintext = utf8('{"method":"signValidity","params":{}}')
		const { payload, responseKey } = await sealRequest(point, plaintext)
		expect(responseKey).toHaveLength(RESPONSE_KEY_BYTES)
		expect(payload).toHaveLength(65 + plaintext.length + 16)
		expect(payload[0]).toBe(4)

		const ctx = await suite.createRecipientContext({ recipientKey: pair.privateKey, enc: payload.slice(0, 65).buffer })
		expect(new Uint8Array(await ctx.open(payload.slice(65).buffer, utf8("oxide-tee/v1/req").buffer))).toEqual(plaintext)
		expect(new Uint8Array(await ctx.export(utf8("oxide-tee/v1/response").buffer, 16))).toEqual(responseKey)

		const nonce = crypto.getRandomValues(new Uint8Array(12))
		const sealed = await suite.aead
			.createEncryptionContext(responseKey.slice().buffer)
			.seal(nonce.buffer, utf8("ok").buffer, utf8("oxide-tee/v1/resp").buffer)
		expect(await openResponse(responseKey, new Uint8Array([...nonce, ...new Uint8Array(sealed)]))).toEqual(utf8("ok"))
	})

	it("draws a fresh encapsulation and response key for each request", async () => {
		const { point } = await recipient()
		const [a, b] = await Promise.all([sealRequest(point, utf8("x")), sealRequest(point, utf8("x"))])
		expect(a.payload.slice(0, 65)).not.toEqual(b.payload.slice(0, 65))
		expect(a.responseKey).not.toEqual(b.responseKey)
	})

	it("refuses a recipient off the curve or of the wrong size", async () => {
		const { point } = await recipient()
		await expect(sealRequest({ x: new Uint8Array(32), y: new Uint8Array(32) }, utf8("x"))).rejects.toThrow()
		await expect(sealRequest({ x: point.x, y: point.x }, utf8("x"))).rejects.toThrow()
		await expect(sealRequest({ x: point.x.slice(1), y: point.y }, utf8("x"))).rejects.toThrow(/32 bytes/)
	})

	it("refuses a response that is too short, altered, or opened under another key", async () => {
		const { point } = await recipient()
		const { responseKey } = await sealRequest(point, utf8("x"))
		const nonce = new Uint8Array(12)
		const sealed = new Uint8Array(
			await suite.aead
				.createEncryptionContext(responseKey.slice().buffer)
				.seal(nonce.buffer, utf8("ok").buffer, utf8("oxide-tee/v1/resp").buffer),
		)
		const response = new Uint8Array([...nonce, ...sealed])
		await expect(openResponse(responseKey, response.slice(0, 27))).rejects.toThrow(OpenError)
		const altered = response.slice()
		altered[20] = (altered[20] ?? 0) ^ 1
		await expect(openResponse(responseKey, altered)).rejects.toThrow(OpenError)
		const other = (await sealRequest(point, utf8("x"))).responseKey
		await expect(openResponse(other, response)).rejects.toThrow(OpenError)
		await expect(openResponse(responseKey.slice(1), response)).rejects.toThrow(/16 bytes/)
	})
})
