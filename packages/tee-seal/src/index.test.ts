import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core"
import { describe, expect, it } from "vitest"
import { OpenError, openResponse, padValidityRequest, RESPONSE_KEY_BYTES, sealRequest, VALIDITY_REQUEST_BUCKETS } from "./index"

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() })
const utf8 = (s: string) => new TextEncoder().encode(s)
const REQ = utf8("pp.bridge.v1/req")

/** A response as the enclave seals one: a fresh nonce, then the plaintext sealed under the response key. */
async function respond(responseKey: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
	const nonce = crypto.getRandomValues(new Uint8Array(12))
	const aead = suite.aead.createEncryptionContext(responseKey.slice().buffer)
	return new Uint8Array([
		...nonce,
		...new Uint8Array(await aead.seal(nonce.buffer, plaintext.slice().buffer, utf8("pp.bridge.v1/resp").buffer)),
	])
}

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
		expect(new Uint8Array(await ctx.open(payload.slice(65).buffer, utf8("pp.bridge.v1/req").buffer))).toEqual(plaintext)
		expect(new Uint8Array(await ctx.export(utf8("pp.bridge.v1/response").buffer, 16))).toEqual(responseKey)

		const nonce = crypto.getRandomValues(new Uint8Array(12))
		const sealed = await suite.aead
			.createEncryptionContext(responseKey.slice().buffer)
			.seal(nonce.buffer, utf8("ok").buffer, utf8("pp.bridge.v1/resp").buffer)
		expect(await openResponse(responseKey, new Uint8Array([...nonce, ...new Uint8Array(sealed)]))).toEqual(utf8("ok"))
	})

	it("draws a fresh encapsulation and response key for each request", async () => {
		const { point } = await recipient()
		const [a, b] = await Promise.all([sealRequest(point, utf8("x")), sealRequest(point, utf8("x"))])
		expect(a.payload.slice(0, 65)).not.toEqual(b.payload.slice(0, 65))
		expect(a.responseKey).not.toEqual(b.responseKey)
	})

	it("refuses a recipient off the curve, or with a coordinate of any length but 32", async () => {
		const { point } = await recipient()
		await expect(sealRequest({ x: new Uint8Array(32), y: new Uint8Array(32) }, utf8("x"))).rejects.toThrow()
		await expect(sealRequest({ x: point.x, y: point.x }, utf8("x"))).rejects.toThrow()
		const long = (c: Uint8Array) => new Uint8Array([...c, 0])
		for (const bad of [
			{ x: point.x.slice(1), y: point.y },
			{ x: long(point.x), y: point.y },
			{ x: point.x, y: point.y.slice(1) },
			{ x: point.x, y: long(point.y) },
		])
			await expect(sealRequest(bad, utf8("x"))).rejects.toThrow(/32 bytes/)
	})

	it("seals and opens exactly the bytes of a view, and leaves the caller's key as it was", async () => {
		const { pair, point } = await recipient()
		// A Buffer's slice is a view of its backing store, so only a copy of the view's own bytes is safe to hand on.
		for (const plaintext of [Buffer.from("..pooled..").subarray(2, 8), utf8("..pooled..").subarray(2, 8)]) {
			const { payload } = await sealRequest(point, plaintext)
			const ctx = await suite.createRecipientContext({ recipientKey: pair.privateKey, enc: payload.slice(0, 65).buffer })
			expect(new Uint8Array(await ctx.open(payload.slice(65).buffer, REQ.buffer))).toEqual(utf8("pooled"))
		}
		const { responseKey } = await sealRequest(point, utf8("x"))
		const key = Buffer.concat([Buffer.alloc(1), Buffer.from(responseKey)]).subarray(1)
		for (const text of ["one", "two"]) {
			const response = Buffer.concat([Buffer.alloc(3), await respond(responseKey, utf8(text))]).subarray(3)
			expect(await openResponse(key, response)).toEqual(utf8(text))
		}
		expect(new Uint8Array(key)).toEqual(responseKey)
	})

	it("opens an empty response, exactly a nonce and a tag long", async () => {
		const { point } = await recipient()
		const { responseKey } = await sealRequest(point, utf8("x"))
		const response = await respond(responseKey, new Uint8Array(0))
		expect(response).toHaveLength(28)
		expect(await openResponse(responseKey, response)).toEqual(new Uint8Array(0))
	})

	it("refuses a response that is too short, altered anywhere, opened under another key, or a key not 16 bytes", async () => {
		const { point } = await recipient()
		const { responseKey } = await sealRequest(point, utf8("x"))
		const response = await respond(responseKey, utf8("ok"))
		const short = openResponse(responseKey, response.slice(0, 27))
		await expect(short).rejects.toThrow(OpenError)
		await expect(short).rejects.toThrow(/shorter than a nonce and a tag/)
		// The nonce, the ciphertext and the tag.
		for (const at of [0, 12, response.length - 1]) {
			const altered = response.slice()
			altered[at] = (altered[at] ?? 0) ^ 1
			await expect(openResponse(responseKey, altered)).rejects.toThrow(OpenError)
		}
		const other = (await sealRequest(point, utf8("x"))).responseKey
		await expect(openResponse(other, response)).rejects.toThrow(OpenError)
		// AES-GCM itself would take a 32-byte key, as AES-256.
		for (const key of [responseKey.slice(1), new Uint8Array([...responseKey, ...responseKey])])
			await expect(openResponse(key, response)).rejects.toThrow(/16 bytes/)
	})
})

describe("padValidityRequest", () => {
	// Fails if a request's padded length depends on more than its bucket, or if padding takes one past the enclave's cap.
	it("pads with spaces to the smallest bucket that holds the request, and leaves one past the last as it is", () => {
		const kib = 1024
		const [floor, , , , four, cap] = VALIDITY_REQUEST_BUCKETS as [number, number, number, number, number, number]
		expect(VALIDITY_REQUEST_BUCKETS).toEqual([256 * kib, 512 * kib, 1024 * kib, 2048 * kib, 4096 * kib, 6656 * kib])
		const of = (n: number) => padValidityRequest(new Uint8Array(n).fill(0x7b)).length
		expect([0, 1, floor].map(of)).toEqual([floor, floor, floor])
		expect([floor + 1, four, four + 1, cap].map(of)).toEqual([512 * kib, four, cap, cap])
		expect(of(cap + 1)).toBe(cap + 1)
		const json = utf8('{"method":"signValidity","params":{"v":1}}')
		const padded = padValidityRequest(json)
		expect(padded.subarray(0, json.length)).toEqual(json)
		expect(padded.subarray(json.length).every((b) => b === 0x20)).toBe(true)
		expect(JSON.parse(new TextDecoder().decode(padded))).toEqual({ method: "signValidity", params: { v: 1 } })
	})
})
