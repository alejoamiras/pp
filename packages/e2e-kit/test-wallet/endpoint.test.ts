import type { ChainInfo } from "@aztec-labs/aztec.js/account"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { type Wallet, WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { decrypt, deriveSessionKeys, encrypt, generateKeyPair } from "@aztec-labs/wallet-sdk/crypto"
import { registerWalletSchema, SEAL_VALIDITY_REQUEST, type SealValidityResult } from "@pp/bridge-core/wallet-schema"
import { afterEach, describe, expect, it, vi } from "vitest"
import { walletEndpoint } from "./endpoint"
import { APP_ID } from "./profile"

type Internals = {
	callbacks: { getWallet: unknown }
	activeSessions: Map<string, unknown>
	postToOrigin(origin: string, msg: unknown): void
	handleSecureMessage(msg: unknown): Promise<void>
}

const CONSENT_DENIED: SealValidityResult = { ok: false, refusal: "CONSENT_DENIED" }

/** A frame endpoint over a wallet that answers `answer`, with an app session open on the SDK's handler. */
async function endpoint(answer: unknown = CONSENT_DENIED) {
	const wallet = { [SEAL_VALIDITY_REQUEST]: vi.fn(async () => answer) }
	const getWallet = vi.fn(async (_appId: string, _chainInfo: ChainInfo) => wallet as unknown as Wallet)
	const chainInfo: ChainInfo = { chainId: new Fr(31337), version: new Fr(1) }
	const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
	const config = { walletId: "w", walletName: "w", walletVersion: "0", allowedOrigins: ["https://app.test"], logger }
	const { handler, sealValidityRequest } = walletEndpoint(config as never, { getWallet }, chainInfo)
	const sdk = handler as unknown as Internals
	const [app, frame] = await Promise.all([generateKeyPair(), generateKeyPair()])
	const [appKeys, frameKeys] = await Promise.all([
		deriveSessionKeys(app, frame.publicKey, true),
		deriveSessionKeys(frame, app.publicKey, false),
	])
	sdk.activeSessions.set("s", { sessionId: "s", sharedKey: frameKeys.encryptionKey, origin: "https://app.test", appId: APP_ID })
	const posted: { encrypted: Parameters<typeof decrypt>[1] }[] = []
	sdk.postToOrigin = (_origin, msg) => posted.push(msg as (typeof posted)[number])
	/** The app's call of the method through the SDK's handler, and the handler's decrypted reply. */
	const appCall = async (...args: unknown[]) => {
		const call = { messageId: "1", type: SEAL_VALIDITY_REQUEST, args, chainInfo, appId: APP_ID }
		await sdk.handleSecureMessage({ sessionId: "s", encrypted: await encrypt(appKeys.encryptionKey, jsonStringify(call)) })
		return decrypt(appKeys.encryptionKey, posted.pop()!.encrypted)
	}
	return { sdk, getWallet, wallet, appCall, sealValidityRequest }
}

describe("the frame's endpoint", () => {
	afterEach(() => registerWalletSchema(WalletSchema))

	it("answers the hook's seal and an app's seal through the one getWallet the SDK's handler holds, with the same arguments", async () => {
		registerWalletSchema(WalletSchema)
		const e = await endpoint()
		expect(e.sdk.callbacks.getWallet).toBe(e.getWallet)
		expect(await e.appCall("{}", "0x01")).toMatchObject({ messageId: "1", result: CONSENT_DENIED })
		await expect(e.sealValidityRequest("{}", "0x01")).resolves.toEqual(CONSENT_DENIED)
		expect(e.getWallet.mock.calls).toHaveLength(2)
		expect(e.getWallet.mock.calls[1]).toEqual(e.getWallet.mock.calls[0])
		expect(e.wallet[SEAL_VALIDITY_REQUEST].mock.calls).toEqual([
			["{}", "0x01"],
			["{}", "0x01"],
		])
	})

	it("refuses the call as the SDK's handler does when WalletSchema lacks the method", async () => {
		delete (WalletSchema as Record<string, unknown>)[SEAL_VALIDITY_REQUEST]
		const e = await endpoint()
		const unknown = `Unknown wallet method: ${SEAL_VALIDITY_REQUEST}`
		expect(await e.appCall("{}", "0x01")).toMatchObject({ error: unknown })
		await expect(e.sealValidityRequest("{}", "0x01")).rejects.toThrow(unknown)
		expect(e.wallet[SEAL_VALIDITY_REQUEST]).not.toHaveBeenCalled()
	})

	it("refuses an argument the method's parameter schema refuses, before the wallet sees it", async () => {
		registerWalletSchema(WalletSchema)
		const e = await endpoint()
		expect(await e.appCall({}, "0x01")).toMatchObject({ error: expect.any(String) })
		await expect(e.sealValidityRequest({} as never, "0x01")).rejects.toThrow()
		expect(e.wallet[SEAL_VALIDITY_REQUEST]).not.toHaveBeenCalled()
	})

	it("checks the answer as the app receives it, carried as JSON, and rejects one the result schema refuses", async () => {
		registerWalletSchema(WalletSchema)
		const carried = await endpoint({ ...CONSENT_DENIED, detail: undefined })
		expect(await carried.appCall("{}", "0x01")).toMatchObject({ result: CONSENT_DENIED })
		await expect(carried.sealValidityRequest("{}", "0x01")).resolves.toEqual(CONSENT_DENIED)
		// JSON hands toJSON the property's key; the handler serializes the answer as its envelope's `result`.
		const keyed = await endpoint({ toJSON: (key: string) => (key === "result" ? CONSENT_DENIED : { ok: "neither" }) })
		expect(await keyed.appCall("{}", "0x01")).toMatchObject({ result: CONSENT_DENIED })
		await expect(keyed.sealValidityRequest("{}", "0x01")).resolves.toEqual(CONSENT_DENIED)
		const e = await endpoint({ ok: false, refusal: "CONSENT_DENIED", detail: "free text" })
		await expect(e.sealValidityRequest("{}", "0x01")).rejects.toThrow()
	})
})
