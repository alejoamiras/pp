// `@pp/tee-seal` is the wallet's and the page's half of this package's envelope, with its own copy of the suite and
// labels, and `@pp/tee-seal/testing` the recipient half a test holds in an enclave's place; these tests are the only
// link between them and this package, so a drift on any side fails here.
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { openResponse as walletOpenResponse, sealRequest as walletSealRequest } from "@pp/tee-seal"
import { openRequest as testOpenRequest, sealResponse as testSealResponse, testRecipient } from "@pp/tee-seal/testing"
import { describe, expect, it } from "vitest"
import { generateEncryptionKeypair, OpenError, openRequest, P256PublicKey, sealRequest } from "./encryption"

const utf8 = (s: string) => new TextEncoder().encode(s)
const keyOf = (p: { x: Uint8Array; y: Uint8Array }) =>
	P256PublicKey.fromCoordinates({ x: Buffer32.fromBuffer(Buffer.from(p.x)), y: Buffer32.fromBuffer(Buffer.from(p.y)) })
const pointOf = (k: Awaited<ReturnType<typeof generateEncryptionKeypair>>) => ({
	x: new Uint8Array(k.publicKey.x.toBuffer()),
	y: new Uint8Array(k.publicKey.y.toBuffer()),
})

describe("the wallet's envelope and the enclave's", () => {
	it("opens in the enclave what the wallet seals, and opens in the wallet the enclave's response", async () => {
		const keypair = await generateEncryptionKeypair()
		const request = utf8('{"method":"signValidity","params":{"v":1}}')
		const { payload, responseKey } = await walletSealRequest(pointOf(keypair), request)
		const opened = await openRequest(keypair, Buffer.from(payload))
		expect(new Uint8Array(opened.innerPlaintext)).toEqual(request)
		const response = await opened.sealResponse(Buffer.from("signed"))
		expect(new Uint8Array(await walletOpenResponse(responseKey, new Uint8Array(response)))).toEqual(utf8("signed"))
	})

	it("refuses in the enclave a wallet request sealed to another key, and in the wallet a response under another key", async () => {
		const [keypair, other] = await Promise.all([generateEncryptionKeypair(), generateEncryptionKeypair()])
		const { payload } = await walletSealRequest(pointOf(other), utf8("x"))
		await expect(openRequest(keypair, Buffer.from(payload))).rejects.toThrow()
		const opened = await openRequest(other, Buffer.from(payload))
		const response = await opened.sealResponse(Buffer.from("y"))
		const mine = await walletSealRequest(pointOf(keypair), utf8("x"))
		await expect(walletOpenResponse(mine.responseKey, new Uint8Array(response))).rejects.toThrow(OpenError)
	})

	it("opens in the test recipient what the enclave's own sender seals, and opens there the test recipient's response", async () => {
		const recipient = await testRecipient()
		const key = keyOf(recipient.point)
		const sealed = await sealRequest(key, Buffer.from("request"))
		const opened = await testOpenRequest(recipient, new Uint8Array(sealed.wirePayload))
		expect(opened.plaintext).toEqual(utf8("request"))
		const response = await testSealResponse(opened.responseKey, utf8("response"))
		expect(new Uint8Array(await sealed.openResponse(Buffer.from(response)))).toEqual(utf8("response"))
	})

	it("opens in the enclave, under a test recipient's key pair, what the wallet seals to that recipient", async () => {
		const recipient = await testRecipient()
		const keypair = {
			publicKey: keyOf(recipient.point),
			privateKey: recipient.privateKey,
		}
		const { payload } = await walletSealRequest(recipient.point, utf8("request"))
		expect(new Uint8Array((await openRequest(keypair, Buffer.from(payload))).innerPlaintext)).toEqual(utf8("request"))
	})

	it("refuses across a disclosed domain: the enclave opening with one refuses the wallet's request, and the test recipient the enclave's", async () => {
		const keypair = await generateEncryptionKeypair()
		const domain = utf8("domain")
		const { payload } = await walletSealRequest(pointOf(keypair), utf8("x"))
		await expect(openRequest(keypair, Buffer.from(payload), domain)).rejects.toThrow(OpenError)
		await expect(openRequest(keypair, Buffer.from(payload))).resolves.toBeDefined()
		const recipient = await testRecipient()
		const key = keyOf(recipient.point)
		const withDomain = await sealRequest(key, Buffer.from("x"), domain)
		await expect(testOpenRequest(recipient, new Uint8Array(withDomain.wirePayload))).rejects.toThrow(OpenError)
	})
})
