/**
 * Whether a deployment file's `bridge.token` is the hub's derivation from the file's own pins: the
 * hub, the pool's asset, the token's decimals and words, the registry and `expected.tokenClassId`.
 * Only the constructor's encoding comes from the committed artifact, so the answer does not depend
 * on which token class this tree builds. Relative imports carry their extension so Node loads this
 * module as it is (the web build does).
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { labelledTokenArtifact } from "@pp/bridge-core/artifacts"
import { hubTokenConstructor, hubTokenInstance } from "@pp/bridge-core/hub-token-address"
import type { TestnetDeployment } from "./schema.ts"

type Pinned = Pick<Required<TestnetDeployment>, "pool" | "bridge" | "expected">

/** What is wrong with the file's token pins, or `undefined` when they derive its `bridge.token`. */
export async function tokenPinsProblem(d: Pinned): Promise<string | undefined> {
	const { bridge: b } = d
	let token: string
	let same: boolean
	try {
		const derived = await hubTokenInstance(hubTokenConstructor(labelledTokenArtifact), {
			hub: AztecAddress.fromStringUnsafe(b.hub),
			erc20: d.pool.asset,
			words: { nameWord: b.nameWord, symbolWord: b.symbolWord, decimals: b.decimals },
			tokenClassId: d.expected.tokenClassId,
			registry: AztecAddress.fromStringUnsafe(b.registry),
		})
		token = derived.address.toString()
		same = BigInt(token) === BigInt(b.token)
	} catch (e) {
		return `the token pins derive no token: ${e instanceof Error ? e.message : String(e)}`
	}
	if (same) return undefined
	return `bridge.token ${b.token} is not the hub's token for the file's decimals, nameWord, symbolWord and expected.tokenClassId, which derive ${token}`
}
