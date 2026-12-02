import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { type Address, getAbiItem, type Hex, keccak256, type PublicClient } from "viem"
import { PORTAL_FACTORY_ABI, PROCESSOR_PORTAL_ABI } from "../factory-abi"
import { assertGenerationBindings, BindingMismatchError, type BindingsClient, rollupEndpointsOf } from "../generation-bindings"
import { hubBindingAt, hubPortalAt } from "../hub-l2"
import { predictPortal } from "../portal-address"
import type { StackManifest } from "../stack-manifest"
import { guarded } from "./boundary"
import { BridgeClientError } from "./errors"
import { MULTICALL3, MULTICALL3_CODEHASH } from "./multicall"
import { freshHead, windowedLogs } from "./resolve"
import { MAX_BATCH } from "./select"
import { bridgeOf } from "./session"
import { type BridgeDeployment, deploymentId } from "./types"

const PORTAL_CREATED = getAbiItem({ abi: PORTAL_FACTORY_ABI, name: "PortalCreated" })

/** What a manifest names for one bridge generation, copied out of it. */
export type NamedDeployment = Omit<BridgeDeployment, "rollupVersion"> & { factory: Address; hub: Hex }

/**
 * A checked deployment; `outbox` is the Outbox the portal and the node both name. `maxBatch` is how
 * many spends one send may carry: `MAX_BATCH` when Multicall3's pinned code is at its address, else 1.
 */
export type ClientDeployment = BridgeDeployment & { id: string; outbox: Address; maxBatch: number }

/** What `verifyDeployment` checks; `maxBatch` is read on its own (`batchCapOf`), so a failed read is not kept with it. */
export type CheckedDeployment = Omit<ClientDeployment, "maxBatch">

export type DeploymentReader = BindingsClient & Pick<PublicClient, "getChainId" | "request" | "getLogs">

export type DeploymentNode = Pick<AztecNode, "getNodeInfo" | "getPublicStorageAt">

/** @throws BridgeClientError `DEPLOYMENT_MISMATCH` when the manifest carries no bridge. */
export function namedDeployment(m: StackManifest): NamedDeployment {
	const { factory, portal, hub, token, deployBlock } = bridgeOf(m)
	return { chainId: m.chainId, factory, portal, hub, token, asset: m.pool.asset, poolVault: m.pool.poolVault, deployBlock }
}

/**
 * `d` once the L1 RPC and the Aztec node agree with it: both are on its chain; its portal is the
 * factory's CREATE2 clone for the pool's asset and the one the factory holds for it, bound to its hub,
 * its vault and the rollup the node follows; the hub binds the asset to its token and records its
 * portal for that token, the sender each claim consumes from and the portal each exit pays through;
 * and the portal was created at or after its scan start, which every bridge lookup begins from. The
 * hub's entries are read at the slots this tree's hub layout names and its class is not checked: a hub
 * that keeps them elsewhere reads as a mismatch, and one storing these words there passes. Reads
 * and the code at `d`'s addresses are trusted, so this catches a manifest whose parts disagree or an
 * endpoint on another chain, not an RPC that lies consistently.
 * @throws BridgeClientError `CHAIN_MISMATCH`, `DEPLOYMENT_MISMATCH`; `RPC_FAILED` when a read fails
 */
export function verifyDeployment(reader: DeploymentReader, node: DeploymentNode, d: NamedDeployment): Promise<CheckedDeployment> {
	return guarded(async () => {
		const [chainId, info] = await Promise.all([reader.getChainId(), node.getNodeInfo()])
		if (chainId !== d.chainId || info.l1ChainId !== d.chainId) throw new BridgeClientError("CHAIN_MISMATCH")
		const rollup = await rollupEndpointsOf({ getNodeInfo: async () => info })
		const factory = { address: d.factory, abi: PORTAL_FACTORY_ABI } as const
		const implementation = await reader.readContract({ ...factory, functionName: "IMPLEMENTATION" })
		if (predictPortal(d.factory, implementation, d.asset) !== d.portal.toLowerCase()) throw new BridgeClientError("DEPLOYMENT_MISMATCH")
		// The client has no expectation of its own for the guardian or the cap; it takes the chain's,
		// so what the check binds is the hub, the rollup, the vault and the portal.
		const [guardian, lifetimeCap] = await Promise.all([
			reader.readContract({ ...factory, functionName: "owner" }),
			reader.readContract({ address: implementation, abi: PROCESSOR_PORTAL_ABI, functionName: "LIFETIME_CAP" }),
		])
		const expected = { factory: d.factory, implementation, hub: d.hub, guardian, ...rollup, pool: d.poolVault, lifetimeCap }
		await assertGenerationBindings(reader, { ...expected, portals: [{ token: d.asset, portal: d.portal }] }, "client").catch((e) => {
			throw e instanceof BindingMismatchError ? new BridgeClientError("DEPLOYMENT_MISMATCH") : e
		})
		const [token, portal] = await Promise.all([hubBindingAt(node, d.hub, d.asset), hubPortalAt(node, d.hub, d.token)])
		if (token === undefined || BigInt(token) !== BigInt(d.token)) throw new BridgeClientError("DEPLOYMENT_MISMATCH")
		if (portal?.toLowerCase() !== d.portal.toLowerCase()) throw new BridgeClientError("DEPLOYMENT_MISMATCH")
		const head = await freshHead(reader)
		const created = await windowedLogs(d.deployBlock, head, true, (fromBlock, toBlock) =>
			reader.getLogs({ address: d.factory, event: PORTAL_CREATED, args: { token: d.asset, portal: d.portal }, fromBlock, toBlock }),
		)
		if (!created.length) throw new BridgeClientError("DEPLOYMENT_MISMATCH")
		const { factory: _, ...rest } = d
		return { ...rest, rollupVersion: rollup.rollupVersion, outbox: rollup.outbox, id: deploymentId(d) }
	})
}

/**
 * `MAX_BATCH` when the code at `MULTICALL3` hashes to the pinned runtime; 1 when it is absent or other.
 * @throws BridgeClientError `RPC_FAILED` when the code cannot be read, which says nothing of it
 */
export function batchCapOf(reader: Pick<PublicClient, "request">): Promise<number> {
	return guarded(async () => {
		const code = await reader.request({ method: "eth_getCode", params: [MULTICALL3, "latest"] })
		return typeof code === "string" && code.length > 2 && keccak256(code as Hex) === MULTICALL3_CODEHASH ? MAX_BATCH : 1
	})
}
