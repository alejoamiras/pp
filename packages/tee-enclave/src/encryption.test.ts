import { describe, expect, it } from "vitest"
import { OpenError, generateEncryptionKeypair, openRequest, sealRequest } from "./encryption"

const NONCE_BYTES = 12
const TAG_BYTES = 16
const nonceOf = (response: Buffer) => response.subarray(0, NONCE_BYTES).toString("hex")

/** One sealed request, opened twice by the same keypair. */
async function openedTwice() {
	const keypair = await generateEncryptionKeypair()
	const sealed = await sealRequest(keypair.publicKey, Buffer.from("request"))
	const [a, b] = [await openRequest(keypair, sealed.wirePayload), await openRequest(keypair, sealed.wirePayload)]
	return { keypair, sealed, a, b }
}

describe("response sealing", () => {
	it("a repeated request gets two answers that both open", async () => {
		const { sealed, a, b } = await openedTwice()
		const [first, second] = [await a.sealResponse(Buffer.from("first")), await b.sealResponse(Buffer.from("second"))]
		expect(nonceOf(first)).not.toBe(nonceOf(second))
		expect((await sealed.openResponse(first)).toString()).toBe("first")
		expect((await sealed.openResponse(second)).toString()).toBe("second")
	})

	it("each response carries its own nonce, even for the same answer from the same opened request", async () => {
		const { sealed, a, b } = await openedTwice()
		const responses = [
			await a.sealResponse(Buffer.from("same")),
			await a.sealResponse(Buffer.from("same")),
			await b.sealResponse(Buffer.from("same")),
		]
		expect(new Set(responses.map(nonceOf)).size).toBe(3)
		expect(new Set(responses.map((r) => r.toString("hex"))).size).toBe(3)
		for (const r of responses) expect((await sealed.openResponse(r)).toString()).toBe("same")
	})

	it("an empty answer round-trips at the shortest length a response can have", async () => {
		const { sealed, a } = await openedTwice()
		const response = await a.sealResponse(Buffer.alloc(0))
		expect(response.length).toBe(NONCE_BYTES + TAG_BYTES)
		expect((await sealed.openResponse(response)).length).toBe(0)
	})

	it("refuses with OpenError a response with a flipped byte, one too short, or one sealed for another request", async () => {
		const { keypair, sealed, a } = await openedTwice()
		const response = await a.sealResponse(Buffer.from("answer"))
		for (const at of [0, NONCE_BYTES - 1, NONCE_BYTES, response.length - 1]) {
			const flipped = Buffer.from(response)
			flipped[at] = (flipped[at] as number) ^ 1
			await expect(sealed.openResponse(flipped), `byte ${at}`).rejects.toThrow(OpenError)
		}
		await expect(sealed.openResponse(response.subarray(0, NONCE_BYTES + TAG_BYTES - 1))).rejects.toThrow(
			new OpenError("encrypted response too short"),
		)
		const other = await sealRequest(keypair.publicKey, Buffer.from("request"))
		await expect(other.openResponse(response)).rejects.toThrow(OpenError)
	})
})

describe("request opening", () => {
	it("opens a request only under the domain bytes it was sealed with", async () => {
		const keypair = await generateEncryptionKeypair()
		const domain = Uint8Array.from([1, 2, 3])
		const bound = await sealRequest(keypair.publicKey, Buffer.from("request"), domain)
		expect((await openRequest(keypair, bound.wirePayload, Uint8Array.from([1, 2, 3]))).innerPlaintext.toString()).toBe("request")
		await expect(openRequest(keypair, bound.wirePayload, Uint8Array.from([1, 2, 4]))).rejects.toThrow(OpenError)
		await expect(openRequest(keypair, bound.wirePayload)).rejects.toThrow(OpenError)
		const unbound = await sealRequest(keypair.publicKey, Buffer.from("request"))
		await expect(openRequest(keypair, unbound.wirePayload, domain)).rejects.toThrow(OpenError)
	})

	it("tells an empty domain from no domain", async () => {
		const keypair = await generateEncryptionKeypair()
		const empty = await sealRequest(keypair.publicKey, Buffer.from("request"), new Uint8Array(0))
		const none = await sealRequest(keypair.publicKey, Buffer.from("request"))
		await expect(openRequest(keypair, empty.wirePayload)).rejects.toThrow(OpenError)
		await expect(openRequest(keypair, none.wirePayload, new Uint8Array(0))).rejects.toThrow(OpenError)
		expect((await openRequest(keypair, empty.wirePayload, new Uint8Array(0))).innerPlaintext.toString()).toBe("request")
	})

	it("refuses a flipped request byte with OpenError, and a payload too short to hold the sender key", async () => {
		const keypair = await generateEncryptionKeypair()
		const sealed = await sealRequest(keypair.publicKey, Buffer.from("request"))
		const flipped = Buffer.from(sealed.wirePayload)
		flipped[flipped.length - 1] = (flipped[flipped.length - 1] as number) ^ 1
		await expect(openRequest(keypair, flipped)).rejects.toThrow(OpenError)
		await expect(openRequest(keypair, sealed.wirePayload.subarray(0, 64))).rejects.toThrow("encrypted payload too short")
	})
})
