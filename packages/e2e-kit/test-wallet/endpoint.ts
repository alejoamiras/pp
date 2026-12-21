/**
 * The frame's wallet endpoint. The SDK's handler answers an app's calls through `callbacks.getWallet`, and the suite's
 * control hook answers `sealValidityRequest` and `sealSpendRequest` through that same function and the same steps, taken
 * with the SDK's own helpers: the method must be on `WalletSchema` and its arguments pass its parameter schema; the
 * answer, carried as the handler sends it, then passes its result schema, as the app's side of the SDK checks it.
 */
import type { ChainInfo } from "@aztec-labs/aztec.js/account"
import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import {
	type ApiSchema,
	getSchemaParameters,
	getSchemaReturnType,
	parseWithOptionals,
	schemaHasMethod,
} from "@aztec-labs/foundation/schemas"
import {
	type IframeConnectionCallbacks,
	type IframeConnectionConfig,
	IframeConnectionHandler,
} from "@aztec-labs/wallet-sdk/iframe/handlers"
import { SEAL_VALIDITY_REQUEST, type SealSpendResult, type SealValidityResult, SPEND_SEAL_REQUEST } from "@pp/bridge-core/wallet-schema"
import { APP_ID } from "./profile"

/** One call as an app makes it through the SDK: the handler's dispatch to `wallet`, then the app side's check of the answer. */
async function dispatch(wallet: unknown, type: string, args: unknown[]): Promise<unknown> {
	const schema = WalletSchema as unknown as ApiSchema
	if (!schemaHasMethod(schema, type)) throw new Error(`Unknown wallet method: ${type}`)
	const parsed = await parseWithOptionals(args, getSchemaParameters(schema[type]))
	const answer = await (wallet as Record<string, (...a: unknown[]) => Promise<unknown>>)[type](...parsed)
	// The handler sends the answer as JSON, as its envelope's `result`, so the app's side checks what survives that.
	const { result } = JSON.parse(jsonStringify({ result: answer })) as { result: unknown }
	return getSchemaReturnType(schema[type]).parseAsync(result)
}

export function walletEndpoint(config: IframeConnectionConfig, callbacks: IframeConnectionCallbacks, chainInfo: ChainInfo) {
	const handler = new IframeConnectionHandler(config, callbacks)
	// The handler gives getWallet the chain info as the app's message carried it: JSON, not field elements.
	const carried = JSON.parse(jsonStringify(chainInfo)) as ChainInfo
	const call = async (type: string, args: unknown[]) => dispatch(await callbacks.getWallet(APP_ID, carried), type, args)
	const sealValidityRequest = async (draft: string, tee: string) =>
		(await call(SEAL_VALIDITY_REQUEST, [draft, tee])) as SealValidityResult
	const sealSpendRequest = async (intent: string, tee: string) => (await call(SPEND_SEAL_REQUEST, [intent, tee])) as SealSpendResult
	return { handler, sealValidityRequest, sealSpendRequest }
}
