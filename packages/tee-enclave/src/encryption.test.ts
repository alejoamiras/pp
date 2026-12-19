import { describe, expect, it } from "vitest"
import { generateEncryptionKeypair, openRequest, sealRequest } from "./encryption"

const NONCE_BYTES = 12
const nonceOf = (response: Buffer) => response.subarray(0, NONCE_BYTES).toString("hex")

/** One sealed request, opened twice by the same keypair. */
async function openedTwice() {
	const keypair = await generateEncryptionKeypair()
	const sealed = await sealRequest(keypair.publicKey, Buffer.from("request"))
	const [a, b] = [await openRequest(keypair, sealed.wirePayload), await openRequest(keypair, sealed.wirePayload)]
	return { sealed, a, b }
}

describe("response sealing", () => {
	it("a repeated request gets two answers that both open", async () => {
		const { sealed, a, b } = await openedTwice()
		const [first, second] = [await a.sealResponse(Buffer.from("first")), await b.sealResponse(Buffer.from("second"))]
		expect(nonceOf(first)).not.toBe(nonceOf(second))
		expect((await sealed.openResponse(first)).toString()).toBe("first")
		expect((await sealed.openResponse(second)).toString()).toBe("second")
	})

	it("each response carries its own nonce, even for the same answer", async () => {
		const { sealed, a, b } = await openedTwice()
		const [first, second] = [await a.sealResponse(Buffer.from("same")), await b.sealResponse(Buffer.from("same"))]
		expect(nonceOf(first)).not.toBe(nonceOf(second))
		expect(first.equals(second)).toBe(false)
		expect((await sealed.openResponse(second)).toString()).toBe("same")
	})

	it("refuses a response with a flipped nonce or ciphertext byte, or one too short to hold nonce and tag", async () => {
		const { sealed, a } = await openedTwice()
		const response = await a.sealResponse(Buffer.from("answer"))
		for (const at of [0, NONCE_BYTES - 1, NONCE_BYTES, response.length - 1]) {
			const flipped = Buffer.from(response)
			flipped[at] = (flipped[at] as number) ^ 1
			await expect(sealed.openResponse(flipped), `byte ${at}`).rejects.toThrow()
		}
		await expect(sealed.openResponse(response.subarray(0, NONCE_BYTES + 15))).rejects.toThrow("encrypted response too short")
	})
})

describe("request domain", () => {
	it("opens a request only under the domain bytes it was sealed with", async () => {
		const keypair = await generateEncryptionKeypair()
		const domain = Uint8Array.from([1, 2, 3])
		const bound = await sealRequest(keypair.publicKey, Buffer.from("request"), domain)
		expect((await openRequest(keypair, bound.wirePayload, Uint8Array.from([1, 2, 3]))).innerPlaintext.toString()).toBe("request")
		await expect(openRequest(keypair, bound.wirePayload, Uint8Array.from([1, 2, 4]))).rejects.toThrow()
		await expect(openRequest(keypair, bound.wirePayload)).rejects.toThrow()
		const unbound = await sealRequest(keypair.publicKey, Buffer.from("request"))
		await expect(openRequest(keypair, unbound.wirePayload, domain)).rejects.toThrow()
	})
})
