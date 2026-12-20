import type { ChainInfo } from "@aztec-labs/aztec.js/account"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { type Wallet, WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { decrypt, deriveSessionKeys, encrypt, generateKeyPair } from "@aztec-labs/wallet-sdk/crypto"
import { registerWalletSchema, SEAL_VALIDITY_REQUEST } from "@pp/bridge-core/wallet-schema"
import { expect, it, vi } from "vitest"
import { walletEndpoint } from "./endpoint"
import { APP_ID } from "./profile"

type Internals = {
	callbacks: { getWallet: unknown }
	activeSessions: Map<string, unknown>
	postToOrigin(origin: string, msg: unknown): void
	handleSecureMessage(msg: unknown): Promise<void>
}

it("answers the hook's seal and an app's seal through the one getWallet the SDK's handler holds", async () => {
	registerWalletSchema(WalletSchema)
	const answer = { ok: false, refusal: "CONSENT_DENIED" } as const
	const wallet = { [SEAL_VALIDITY_REQUEST]: vi.fn(async () => answer) }
	const getWallet = vi.fn(async (_appId: string, _chainInfo: ChainInfo) => wallet as unknown as Wallet)
	const chainInfo: ChainInfo = { chainId: new Fr(31337), version: new Fr(1) }
	const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
	const config = { walletId: "w", walletName: "w", walletVersion: "0", allowedOrigins: ["https://app.test"], logger }
	const { handler, sealValidityRequest } = walletEndpoint(config as never, { getWallet }, chainInfo)
	const sdk = handler as unknown as Internals
	expect(sdk.callbacks.getWallet).toBe(getWallet)

	const [app, frame] = await Promise.all([generateKeyPair(), generateKeyPair()])
	const [appKeys, frameKeys] = await Promise.all([
		deriveSessionKeys(app, frame.publicKey, true),
		deriveSessionKeys(frame, app.publicKey, false),
	])
	sdk.activeSessions.set("s", { sessionId: "s", sharedKey: frameKeys.encryptionKey, origin: "https://app.test", appId: APP_ID })
	const posted: { encrypted: Parameters<typeof decrypt>[1] }[] = []
	sdk.postToOrigin = (_origin, msg) => posted.push(msg as (typeof posted)[number])
	const call = { messageId: "1", type: SEAL_VALIDITY_REQUEST, args: ["{}", "0x01"], chainInfo, appId: APP_ID }
	await sdk.handleSecureMessage({ sessionId: "s", encrypted: await encrypt(appKeys.encryptionKey, jsonStringify(call)) })
	expect(posted).toHaveLength(1)
	expect(await decrypt(appKeys.encryptionKey, posted[0]!.encrypted)).toMatchObject({ messageId: "1", result: answer })

	await expect(sealValidityRequest("{}", "0x01")).resolves.toEqual(answer)
	// The SDK hands getWallet the chain info as the app's JSON carried it, so the two calls agree once serialized.
	const asked = getWallet.mock.calls.map(([appId, info]) => [appId, jsonStringify(info)])
	expect(asked).toEqual([
		[APP_ID, jsonStringify(chainInfo)],
		[APP_ID, jsonStringify(chainInfo)],
	])
	expect(wallet[SEAL_VALIDITY_REQUEST].mock.calls).toEqual([
		["{}", "0x01"],
		["{}", "0x01"],
	])
})
