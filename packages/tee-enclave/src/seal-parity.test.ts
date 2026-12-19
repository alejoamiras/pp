// `@pp/tee-seal` is the wallet's and the page's half of this package's envelope, with its own copy of the suite and
// labels; these tests are the only link between the two, so a drift on either side fails here.
import { openResponse as walletOpenResponse, sealRequest as walletSealRequest } from "@pp/tee-seal"
import { describe, expect, it } from "vitest"
import { generateEncryptionKeypair, OpenError, openRequest } from "./encryption"

const utf8 = (s: string) => new TextEncoder().encode(s)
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
})
