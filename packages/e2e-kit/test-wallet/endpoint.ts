/**
 * The frame's wallet endpoint. The SDK's handler answers an app's calls through `callbacks.getWallet`, and the suite's
 * control hook answers `sealValidityRequest` through that same function, so both reach one wallet method.
 */
import type { ChainInfo } from "@aztec-labs/aztec.js/account"
import {
	type IframeConnectionCallbacks,
	type IframeConnectionConfig,
	IframeConnectionHandler,
} from "@aztec-labs/wallet-sdk/iframe/handlers"
import { SEAL_VALIDITY_REQUEST, type SealValidityResult } from "@pp/bridge-core/wallet-schema"
import { APP_ID } from "./profile"

type Sealer = Record<typeof SEAL_VALIDITY_REQUEST, (draft: string, tee: string) => Promise<SealValidityResult>>

export function walletEndpoint(config: IframeConnectionConfig, callbacks: IframeConnectionCallbacks, chainInfo: ChainInfo) {
	const handler = new IframeConnectionHandler(config, callbacks)
	/** The wallet method the handler dispatches an app's `sealValidityRequest` to, reached the way the handler reaches it. */
	const sealValidityRequest = async (draft: string, tee: string): Promise<SealValidityResult> =>
		((await callbacks.getWallet(APP_ID, chainInfo)) as unknown as Sealer)[SEAL_VALIDITY_REQUEST](draft, tee)
	return { handler, sealValidityRequest }
}
