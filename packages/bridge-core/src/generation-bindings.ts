/**
 * A generation's L1 bindings read back from chain and compared with what its deployer chose. The
 * guardian's sweep moves only strays: it refuses a clone's own token and reverts if that token's balance
 * moves. So a spend accepted by a portal bound to another hub, rollup, vault or enclave registry is stuck
 * for good, and the guardian opens entries only once this passes.
 */
import type { Address, Hash, Hex, PublicClient } from "viem"
import { PORTAL_FACTORY_ABI, PROCESSOR_PORTAL_ABI } from "./factory-abi"

export interface ExpectedBindings {
	factory: Address
	implementation: Address
	/** The L2 hub's Aztec address, as the 32-byte word the contracts store. */
	hub: Hex
	/** The factory's owner, the only key that can open or close entries. */
	guardian: Address
	/** The rollup the hub lives on (`rollupEndpointsOf`). The implementation pins the registry's
	 *  canonical rollup when it is built, which can differ if the registry moved during the deploy. */
	rollup: Address
	inbox: Address
	outbox: Address
	rollupVersion: bigint
	pool: Address
	/** The enclave registry whose keys co-sign every exit. Absent, as for a reader without the deploy's
	 *  inputs, it need only hold code. */
	teeRegistry?: Address
	/** Portals that must already exist, each holding its token. Empty before the first `createPortal`. */
	portals: readonly { token: Address; portal: Address }[]
}

/** The first binding that disagreed. `binding` names the read, e.g. `implementation.POOL`. */
export class BindingMismatchError extends Error {
	constructor(
		readonly binding: string,
		readonly actual: string,
		readonly expected: string,
		label: string,
	) {
		super(`${label}: ${binding} is ${actual}, expected ${expected}`)
		this.name = "BindingMismatchError"
	}
}

export type BindingsClient = Pick<PublicClient, "readContract" | "getCode">

type BlockPin = { blockHash?: Hash; requireCanonical?: boolean }

async function hasCode(client: BindingsClient, address: Address, at: BlockPin): Promise<boolean> {
	const pin = at.blockHash ? { blockHash: at.blockHash, requireCanonical: at.requireCanonical } : {}
	const code = await client.getCode({ address, ...pin })
	return code !== undefined && code !== "0x"
}

/** The part of an Aztec node this module reads; an `AztecNode` satisfies it. */
export interface RollupInfoSource {
	getNodeInfo(): Promise<{
		rollupVersion: number
		l1ContractAddresses: {
			rollupAddress: { toString(): string }
			inboxAddress: { toString(): string }
			outboxAddress: { toString(): string }
		}
	}>
}

/** A node answer naming another L1 chain, registry, rollup, Inbox, Outbox or rollup version than the approved ones. */
export class NodeMovedError extends Error {
	override readonly name = "NodeMovedError"
}

/** The rollup `node` follows, its Inbox, Outbox and version: the expected values for a hub on it. */
export async function rollupEndpointsOf(
	node: RollupInfoSource,
): Promise<Pick<ExpectedBindings, "rollup" | "inbox" | "outbox" | "rollupVersion">> {
	const info = await node.getNodeInfo()
	return {
		rollup: info.l1ContractAddresses.rollupAddress.toString() as Address,
		inbox: info.l1ContractAddresses.inboxAddress.toString() as Address,
		outbox: info.l1ContractAddresses.outboxAddress.toString() as Address,
		rollupVersion: BigInt(info.rollupVersion),
	}
}

/**
 * Reads the factory's `IMPLEMENTATION`, `L2_HUB`, `owner`, `INBOX` (where `createPortal` registers)
 * and `ROLLUP_VERSION`; the implementation's `FACTORY`, `L2_HUB`, `INBOX`, `OUTBOX`, `ROLLUP` (whose
 * archive and proven checkpoint every co-signature is checked against), `ROLLUP_VERSION`, `POOL` and
 * `TEE_REGISTRY`, and that registry's code when no registry is expected; and for each expected
 * portal, `portalOf(token)` and the clone's `underlying()`. The implementation is read only after the factory is shown to point at it.
 * Says nothing about the entry pause: opening it is the caller's next step.
 *
 * @param label prefixes the error message, naming which deploy path or caller ran the check.
 * @param at binds every read to one header (EIP-1898); latest when absent.
 * @throws BindingMismatchError at the first disagreement; a failed read rejects with viem's error.
 */
export async function assertGenerationBindings(
	client: BindingsClient,
	expected: ExpectedBindings,
	label = "generation",
	at: BlockPin = {},
): Promise<void> {
	const check = (binding: string, actual: string | bigint, want: string | bigint) => {
		if (String(actual).toLowerCase() !== String(want).toLowerCase())
			throw new BindingMismatchError(binding, String(actual), String(want), label)
	}
	const factory = { address: expected.factory, abi: PORTAL_FACTORY_ABI, ...at } as const
	const implementation = { address: expected.implementation, abi: PROCESSOR_PORTAL_ABI, ...at } as const

	check("factory.IMPLEMENTATION", await client.readContract({ ...factory, functionName: "IMPLEMENTATION" }), expected.implementation)
	check("factory.L2_HUB", await client.readContract({ ...factory, functionName: "L2_HUB" }), expected.hub)
	check("factory.owner", await client.readContract({ ...factory, functionName: "owner" }), expected.guardian)
	check("factory.INBOX", await client.readContract({ ...factory, functionName: "INBOX" }), expected.inbox)
	check("factory.ROLLUP_VERSION", await client.readContract({ ...factory, functionName: "ROLLUP_VERSION" }), expected.rollupVersion)
	check("implementation.FACTORY", await client.readContract({ ...implementation, functionName: "FACTORY" }), expected.factory)
	check("implementation.L2_HUB", await client.readContract({ ...implementation, functionName: "L2_HUB" }), expected.hub)
	check("implementation.INBOX", await client.readContract({ ...implementation, functionName: "INBOX" }), expected.inbox)
	check("implementation.OUTBOX", await client.readContract({ ...implementation, functionName: "OUTBOX" }), expected.outbox)
	check(
		"implementation.ROLLUP_VERSION",
		await client.readContract({ ...implementation, functionName: "ROLLUP_VERSION" }),
		expected.rollupVersion,
	)
	check("implementation.ROLLUP", await client.readContract({ ...implementation, functionName: "ROLLUP" }), expected.rollup)
	check("implementation.POOL", await client.readContract({ ...implementation, functionName: "POOL" }), expected.pool)
	const tee = await client.readContract({ ...implementation, functionName: "TEE_REGISTRY" })
	if (expected.teeRegistry !== undefined) check("implementation.TEE_REGISTRY", tee, expected.teeRegistry)
	else if (!(await hasCode(client, tee, at))) throw new BindingMismatchError("implementation.TEE_REGISTRY", tee, "a contract", label)
	for (const { token, portal } of expected.portals) {
		check(`factory.portalOf(${token})`, await client.readContract({ ...factory, functionName: "portalOf", args: [token] }), portal)
		check(
			`${portal}.underlying`,
			await client.readContract({ address: portal, abi: PROCESSOR_PORTAL_ABI, functionName: "underlying", ...at }),
			token,
		)
	}
}
