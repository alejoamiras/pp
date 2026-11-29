import { BridgeClientError } from "@pp/bridge-core"
import { describe, expect, test } from "vitest"
import { asPageError } from "./page-error"

describe("bridge-core's errors as the page reads them", () => {
	test("maps a source only under its own code, and passes anything else through as it came", () => {
		const passed = [
			new BridgeClientError("SPEND_MISMATCH", { source: "UserRejectedRequestError" }),
			new BridgeClientError("RPC_FAILED", { source: "ARTIFACT_MISMATCH" }),
			new BridgeClientError("SPEND_MISMATCH", { source: "ProofGenerationFailed" }),
			new Error("boom"),
			{ code: "RPC_FAILED", source: "UserRejectedRequestError" },
			null,
			undefined,
		]
		for (const err of passed) expect(asPageError(err), String(err)).toBe(err)
	})
})
