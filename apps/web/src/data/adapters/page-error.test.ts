import { BridgeClientError } from "@pp/bridge-core"
import { describe, expect, test } from "vitest"
import { asCollectError, asPageError } from "./page-error"

describe("bridge-core's errors as the page reads them", () => {
	test("maps a source only under its own code, and passes anything else through as it came", () => {
		const passed = [
			new BridgeClientError("SPEND_MISMATCH", { source: "UserRejectedRequestError" }),
			new BridgeClientError("RPC_FAILED", { source: "ARTIFACT_MISMATCH" }),
			new BridgeClientError("SPEND_MISMATCH", { source: "ProofGenerationFailed" }),
			new BridgeClientError("UNCERTAIN", { source: "InsufficientFundsError" }),
			new BridgeClientError("RPC_FAILED", { source: "MethodNotFoundRpcError" }),
			new Error("boom"),
			{ code: "RPC_FAILED", source: "UserRejectedRequestError" },
			null,
			undefined,
		]
		for (const err of passed) expect(asPageError(err), String(err)).toBe(err)
	})

	test("reads a send the node refused for want of funds as the sender's missing ETH", () => {
		const err = asPageError(new BridgeClientError("RPC_FAILED", { source: "InsufficientFundsError" }))
		expect(err).toMatchObject({ code: "SENDER_NO_ETH" })
	})

	test("reads a collect as one its wallet cannot send only when that wallet answered the send without the method, under RPC_FAILED", () => {
		for (const source of ["MethodNotFoundRpcError", "MethodNotSupportedRpcError", "UnsupportedProviderMethodError"]) {
			const err = new BridgeClientError("RPC_FAILED", { source })
			expect(asCollectError(err, true), source).toMatchObject({ code: "WALLET_CANNOT_SEND" })
			// The same pair from a read the RPC answered without the method: the wallet was never asked.
			expect(asCollectError(err, false), source).toBe(err)
		}
		const uncertain = new BridgeClientError("UNCERTAIN", { source: "MethodNotFoundRpcError" })
		expect(asCollectError(uncertain, true)).toBe(uncertain)
		expect(asCollectError(new BridgeClientError("RPC_FAILED", { source: "InsufficientFundsError" }), false)).toMatchObject({
			code: "SENDER_NO_ETH",
		})
	})
})
