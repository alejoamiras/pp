/**
 * What the page registers with a wallet, the only place it hands over an artifact. The token goes without
 * its source-line data (every function's `debugSymbols` and the `fileMap`), which keeps the registration
 * message small: a wallet proves from bytecode and the ABI, error types included, and the class id hashes
 * neither field. A failed simulation then reports the bare assertion, without its quoted source line.
 * Everything else on the page reads the full artifacts from `@pp/bridge-core/artifacts`.
 */
import type { ContractArtifact } from "@aztec-labs/aztec.js/abi"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import type { AppContract } from "./capabilities"

/** `a` without its source-line data; every other field is shared with `a`, never copied or changed. */
export function withoutSourceLines(a: ContractArtifact): ContractArtifact {
	return {
		...a,
		functions: a.functions.map(({ debug: _debug, ...f }) => ({ ...f, debugSymbols: "" })),
		fileMap: {},
	}
}

export const REGISTERED: Readonly<Record<AppContract, ContractArtifact>> = {
	hub: tokenBridgeHubArtifact,
	token: withoutSourceLines(labelledTokenArtifact),
}
