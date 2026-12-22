import { BridgeClientError } from "@pp/bridge-core"
import { SETTLE_REFUSALS } from "@pp/tee-policy/refusals"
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

	// Fails if a collect's failure at the enclave signer, or any refusal the policy can give, reads as a network failure,
	// if one exit's own failure reads as the signer's, or if a Collect all names the one exit the batch cannot tell apart.
	test("reads the signer's answers to a co-signature and one exit's own failures by the page's codes, and a batch's as one refused exit", () => {
		const read = (source: string, batch?: boolean) =>
			(asCollectError(new BridgeClientError("RPC_FAILED", { source }), false, { batch }) as { code?: unknown }).code
		const signer = {
			SignerUnreachable: "SIGNER_UNREACHABLE",
			BUSY: "SIGNER_BUSY",
			UNAVAILABLE: "SIGNER_BUSY",
			CAP_REACHED: "SIGNER_CAP_REACHED",
			ARCHIVE_UNPROVEN: "COLLECT_NOT_FINAL",
			REGISTRY_REFUSED: "SIGNER_REFUSED",
			REQUEST_MALFORMED: "SIGNER_REFUSED",
			METHOD_REFUSED: "SIGNER_REFUSED",
			RESPONSE_MALFORMED: "SIGNER_REFUSED",
			RESPONSE_MISMATCH: "SIGNER_REFUSED",
			PolicySignerRefused: "SIGNER_REFUSED",
		}
		for (const [source, code] of Object.entries(signer)) expect([read(source), read(source, true)], source).toEqual([code, code])
		const own = {
			S1_MISSING: "COLLECT_UNSIGNED_EXIT",
			REGISTRATION_NOT_IN_ARCHIVE: "COLLECT_NOT_FINAL",
			ANCHOR_NOT_IN_ARCHIVE: "COLLECT_NOT_FINAL",
			...Object.fromEntries(SETTLE_REFUSALS.map((code) => [code, "COLLECT_REFUSED"])),
		}
		for (const [source, code] of Object.entries(own))
			expect([read(source), read(source, true)], source).toEqual([code, "COLLECT_ALL_REFUSED"])
		for (const source of ["HttpRequestError", "S2_", "s2_expired", "S2_foo"]) expect(read(source), source).toBe("RPC_FAILED")
		expect(asCollectError(new BridgeClientError("COSIGNER_MISSING", { source: "S2_EXPIRED" }), false)).toMatchObject({
			code: "COSIGNER_MISSING",
		})
	})

	// Fails if a settle request one exit's own transaction cannot give, now or ever, reads as a network failure to retry; if
	// a Collect all names that exit; or if a node that contradicts itself, or the receipt and message it gave when the exit
	// read ready, reads as one exit's failure or as a failed request to retry.
	test.each([
		["S1_MANY", "COLLECT_REFUSED", "COLLECT_ALL_REFUSED"],
		["S1_MALFORMED", "COLLECT_REFUSED", "COLLECT_ALL_REFUSED"],
		["S1_INVALID", "COLLECT_REFUSED", "COLLECT_ALL_REFUSED"],
		["SIGNER_UNREGISTERED", "COLLECT_REFUSED", "COLLECT_ALL_REFUSED"],
		["NOT_IN_ARCHIVE", "COLLECT_NOT_FINAL", "COLLECT_ALL_REFUSED"],
		["NODE_INCONSISTENT", "RPC_INCONSISTENT", "RPC_INCONSISTENT"],
		["TX_NOT_FOUND", "RPC_INCONSISTENT", "RPC_INCONSISTENT"],
		["MESSAGE_MISMATCH", "RPC_INCONSISTENT", "RPC_INCONSISTENT"],
	])("a settle request's %s reads as %s on one collect and %s in a batch", (source, one, batch) => {
		const read = (b: boolean) =>
			(asCollectError(new BridgeClientError("RPC_FAILED", { source }), false, { batch: b }) as { code?: unknown }).code
		expect([read(false), read(true)]).toEqual([one, batch])
	})
})
