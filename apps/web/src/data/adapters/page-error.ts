import { isBridgeClientError } from "@pp/bridge-core"
import { BridgeFailure, ProviderError } from "../errors"

/**
 * bridge-core's errors where the page reads them its own way. It reports the wallet's no before
 * broadcast as `RPC_FAILED`: the page reads the wallet's refusal. It reports a proving file that failed
 * to load or to match as `SPEND_MISMATCH` (`ARTIFACT_MISMATCH`): the page reads `PROVING_FILES_FAILED`,
 * since nothing is wrong with the spend. It reports a proof the prover could not make as `RPC_FAILED`
 * with source `ProofGenerationFailed`, the pool SDK's name for it: the page reads `PROVE_FAILED`, since
 * every proof, a submit's re-proof included, is made before anything is sent. It reports a collect the
 * node refused for want of funds as `RPC_FAILED` with source `InsufficientFundsError`: the page reads
 * `SENDER_NO_ETH`.
 */
export function asPageError(err: unknown): unknown {
	if (!isBridgeClientError(err)) return err
	if (err.code === "RPC_FAILED" && err.source === "UserRejectedRequestError")
		return new ProviderError(4001, "The wallet declined the request.")
	if (err.code === "SPEND_MISMATCH" && err.source === "ARTIFACT_MISMATCH") return new BridgeFailure("PROVING_FILES_FAILED")
	if (err.code === "RPC_FAILED" && err.source === "ProofGenerationFailed") return new BridgeFailure("PROVE_FAILED")
	if (err.code === "RPC_FAILED" && err.source === "InsufficientFundsError") return new BridgeFailure("SENDER_NO_ETH")
	return err
}

/** viem's names for a wallet that lacks the send method, which bridge-core's collect reads as nothing sent. */
const NO_SEND_METHOD: ReadonlySet<unknown> = new Set([
	"MethodNotFoundRpcError",
	"MethodNotSupportedRpcError",
	"UnsupportedProviderMethodError",
])

/**
 * A collect's error as the page reads it: `asPageError`, and `WALLET_CANNOT_SEND` for a wallet without the send
 * method, since a retry from the same account and wallet fails the same way. bridge-core names a read the RPC
 * answered without the method the same way, so only `walletLacksSend`, the wallet's own answer to the send as
 * the guard heard it, tells the two apart.
 */
export function asCollectError(err: unknown, walletLacksSend: boolean): unknown {
	if (walletLacksSend && isBridgeClientError(err) && err.code === "RPC_FAILED" && NO_SEND_METHOD.has(err.source))
		return new BridgeFailure("WALLET_CANNOT_SEND")
	return asPageError(err)
}
