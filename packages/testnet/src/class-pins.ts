/**
 * Whether a deployment file was made by this tree: its `expected.tokenClassId` is the LabelledToken class
 * this tree builds, and its `bridge.hub` is the hub this tree's TokenBridgeHub derives for the file's
 * factory and registry under that class. Both come from the artifacts the page bundles, which are the
 * ones it registers with the wallet: a page built from another tree's classes sends a bridge on L1 and
 * then cannot simulate its claim. Relative imports carry their extension so Node loads this module as
 * it is (the web build does).
 */
import type { ContractInstanceWithAddress } from "@aztec-labs/aztec.js/contracts"
import { getContractClassFromArtifact } from "@aztec-labs/stdlib/contract"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { type HubParams, hubInstance, NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import type { TestnetDeployment } from "./schema.ts"

type Pinned = Pick<Required<TestnetDeployment>, "bridge" | "expected">

const REBUILD = "build it from a commit whose bridge contracts made it"

let tokenClass: Promise<string> | undefined

/** The LabelledToken class this tree builds, as 32-byte hex. */
export function treeTokenClassId(): Promise<string> {
	tokenClass ??= getContractClassFromArtifact(labelledTokenArtifact).then((c) => c.id.toString())
	return tokenClass
}

/** The TEE pair a hub holds: a registry and its L2 recipient, both zero for an unchecked hub. */
export type HubTee = Pick<HubParams, "teeRegistry" | "teeL2Recipient">

/**
 * The pair `bridge`'s hub was deployed with: the TEE pin the bridge records, which `deploy` writes for every registry it
 * binds, so every hub it makes is checked; zero for a file with no pin, which only a generation older than checked hubs
 * is. `deploy`, `open`, `verify-deployment` and the web build all derive the hub through this one rule.
 */
export function hubTeeOf(bridge: Pick<Pinned["bridge"], "teeRegistry" | "teeL2Recipient">): HubTee {
	const { teeRegistry, teeL2Recipient } = bridge
	if (teeRegistry === undefined && teeL2Recipient === undefined) return NO_HUB_TEE
	if (teeRegistry === undefined || teeL2Recipient === undefined)
		throw new Error("the bridge's TEE pin names one of its registry and recipient")
	return { teeRegistry, teeL2Recipient }
}

/** The hub this tree's classes derive for `bridge`'s factory, registry and TEE pin (`hubTeeOf`). */
export async function treeHub(
	bridge: Pick<Pinned["bridge"], "factory" | "registry" | "teeRegistry" | "teeL2Recipient">,
): Promise<ContractInstanceWithAddress> {
	return hubInstance(tokenBridgeHubArtifact, {
		tokenClassId: await treeTokenClassId(),
		factory: bridge.factory,
		registry: bridge.registry,
		...hubTeeOf(bridge),
	})
}

/** Why `tokenClassId` is not the LabelledToken class this tree builds, or `undefined` when it is. */
export async function tokenClassProblem(tokenClassId: string): Promise<string | undefined> {
	const tree = await treeTokenClassId()
	if (BigInt(tokenClassId) === BigInt(tree)) return undefined
	return `expected.tokenClassId ${tokenClassId} is not this tree's LabelledToken class ${tree}, the class deploy creates`
}

/** What is wrong with the file's classes, or `undefined` when this tree made its token class and hub. */
export async function classPinsProblem(d: Pinned): Promise<string | undefined> {
	const wrongClass = await tokenClassProblem(d.expected.tokenClassId)
	if (wrongClass) return `${wrongClass}; ${REBUILD}`
	let hub: ContractInstanceWithAddress
	try {
		hub = await treeHub(d.bridge)
	} catch (e) {
		return `the hub pins derive no hub: ${e instanceof Error ? e.message : String(e)}`
	}
	if (BigInt(hub.address.toString()) === BigInt(d.bridge.hub)) return undefined
	return `bridge.hub ${d.bridge.hub} is not the hub of this tree's TokenBridgeHub class ${hub.currentContractClassId.toString()} for bridge.factory, bridge.registry, the bridge's TEE pin and that token class, which is ${hub.address.toString()}; ${REBUILD}`
}
