/**
 * Whether a deployment file's `bridge.portal` is its factory's clone for the pool's asset: the CREATE2
 * address `createPortal` gives it behind the implementation the factory's constructor creates, its
 * nonce-1 CREATE. Offline, and independent of the classes this tree builds. Imports only viem and a
 * viem-only module, so Node loads it as it is (the web build does).
 */
import { predictPortal } from "@pp/bridge-core/portal-address"
import { getContractAddress } from "viem"
import type { TestnetDeployment } from "./schema.ts"

type Pinned = Pick<Required<TestnetDeployment>, "pool" | "bridge">

/** What is wrong with the file's portal, or `undefined` when it is the factory's clone for the asset. */
export function portalPinsProblem(d: Pinned): string | undefined {
	const implementation = getContractAddress({ from: d.bridge.factory, nonce: 1n })
	const clone = predictPortal(d.bridge.factory, implementation, d.pool.asset)
	if (clone === d.bridge.portal.toLowerCase()) return undefined
	return `bridge.portal ${d.bridge.portal} is not the clone bridge.factory creates for pool.asset, which is ${clone}`
}
