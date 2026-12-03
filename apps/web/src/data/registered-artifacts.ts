/**
 * What the page registers with a wallet, the only place it hands over an artifact, by how the wallet SDK
 * reached the wallet. An extension wallet gets the token without its source-line data (every function's
 * `debugSymbols` and the `fileMap`), which keeps the registration message small; the build checks that set
 * against the largest size measured to register. A wallet proves from bytecode and the ABI, error types
 * included, and the class id hashes neither field. A web wallet gets every artifact as built: without
 * source lines a failed simulation reports the bare assertion, and `NOT_MEMBER_SHAPES` needs the quoted
 * line and the context to read a moved label as nothing sent. Everything else on the page reads the full
 * artifacts from `@pp/bridge-core/artifacts`.
 */
import type { ContractArtifact } from "@aztec-labs/aztec.js/abi"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import type { AppContract } from "./capabilities"
import type { WalletKind } from "./wallet/types"

/** `a` without its source-line data; every other field is shared with `a`, never copied or changed. */
export function withoutSourceLines(a: ContractArtifact): ContractArtifact {
	return {
		...a,
		functions: a.functions.map(({ debug: _debug, ...f }) => ({ ...f, debugSymbols: "" })),
		fileMap: {},
	}
}

export const REGISTERED: Readonly<Record<WalletKind, Readonly<Record<AppContract, ContractArtifact>>>> = {
	extension: { hub: tokenBridgeHubArtifact, token: withoutSourceLines(labelledTokenArtifact) },
	web: { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact },
}
