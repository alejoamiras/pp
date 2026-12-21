/**
 * Test support: a frame endpoint over a stand-in wallet, with an app session open on the SDK's handler, so a test
 * makes a call as the page makes it (encrypted to the handler, dispatched to the wallet, the reply decrypted) and as
 * the suite's control hook makes it.
 */
import type { ChainInfo } from "@aztec-labs/aztec.js/account"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { decrypt, deriveSessionKeys, encrypt, generateKeyPair } from "@aztec-labs/wallet-sdk/crypto"
import { vi } from "vitest"
import { walletEndpoint } from "./endpoint"
import { APP_ID } from "./profile"

type Internals = {
	callbacks: { getWallet: unknown }
	activeSessions: Map<string, unknown>
	postToOrigin(origin: string, msg: unknown): void
	handleSecureMessage(msg: unknown): Promise<void>
}

/** `walletEndpoint` over `wallet`, an app session open on its handler, and the app's call of `type` through it. */
export async function appSession(wallet: object) {
	const getWallet = vi.fn(async (_appId: string, _chainInfo: ChainInfo) => wallet as unknown as Wallet)
	const chainInfo: ChainInfo = { chainId: new Fr(31337), version: new Fr(1) }
	const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
	const config = { walletId: "w", walletName: "w", walletVersion: "0", allowedOrigins: ["https://app.test"], logger }
	const hooks = walletEndpoint(config as never, { getWallet }, chainInfo)
	const sdk = hooks.handler as unknown as Internals
	const [app, frame] = await Promise.all([generateKeyPair(), generateKeyPair()])
	const [appKeys, frameKeys] = await Promise.all([
		deriveSessionKeys(app, frame.publicKey, true),
		deriveSessionKeys(frame, app.publicKey, false),
	])
	sdk.activeSessions.set("s", { sessionId: "s", sharedKey: frameKeys.encryptionKey, origin: "https://app.test", appId: APP_ID })
	const posted: { encrypted: Parameters<typeof decrypt>[1] }[] = []
	sdk.postToOrigin = (_origin, msg) => posted.push(msg as (typeof posted)[number])
	let calls = 0
	/** The app's call of `type` through the SDK's handler, and the handler's decrypted reply to it; calls may overlap. */
	const appCall = async (type: string, ...args: unknown[]): Promise<unknown> => {
		const messageId = String(++calls)
		const call = { messageId, type, args, chainInfo, appId: APP_ID }
		await sdk.handleSecureMessage({ sessionId: "s", encrypted: await encrypt(appKeys.encryptionKey, jsonStringify(call)) })
		for (const reply of [...posted]) {
			const opened = await decrypt<{ messageId?: string }>(appKeys.encryptionKey, reply.encrypted)
			if (opened.messageId !== messageId) continue
			posted.splice(posted.indexOf(reply), 1)
			return opened
		}
		throw new Error(`no reply to call ${messageId}`)
	}
	return { ...hooks, sdk, getWallet, appCall }
}
