import { getContractClassFromArtifact } from "@aztec-labs/stdlib/contract"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "./artifacts"
import { onceFulfilled } from "./client/once"

/**
 * The committed hub and token artifacts' class ids, computed once per process: each hashes every
 * function's bytecode, which takes hundreds of milliseconds for the token and grows with it.
 */
export const committedClassIds = onceFulfilled(async () => ({
	hub: (await getContractClassFromArtifact(tokenBridgeHubArtifact)).id.toString(),
	token: (await getContractClassFromArtifact(labelledTokenArtifact)).id.toString(),
}))
