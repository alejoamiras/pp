/** Reads of the L2 hub: its contract handle, its ERC-20 → token bindings, each token's portal and its TEE pair. */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract, type ContractBase } from "@aztec-labs/aztec.js/contracts"
import type { Fr } from "@aztec-labs/aztec.js/fields"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { deriveStorageSlotInMap } from "@aztec-labs/stdlib/hash"
import { tokenBridgeHubArtifact } from "./artifacts"

export function hubAt(wallet: Wallet, hub: string): ContractBase {
	return Contract.at(AztecAddress.fromStringUnsafe(hub), tokenBridgeHubArtifact, wallet)
}

/** Opaque send options (fee + from + wait); the shape varies by wallet. */
export type SendOpts = Record<string, unknown>

const ZERO_FIELD = `0x${"0".repeat(64)}`

/** The one node read the binding needs; the full node client satisfies it. */
export interface PublicStorageReader {
	getPublicStorageAt(block: "latest", contract: AztecAddress, slot: Fr): Promise<Fr>
}

function hubSlot(name: "token_of" | "portal_of" | "registry" | "tee_registry" | "tee_l2_recipient"): Fr {
	const slot = tokenBridgeHubArtifact.storageLayout[name]?.slot
	if (!slot) throw new Error(`the hub artifact declares no ${name} storage`)
	return slot
}

/** The `token_of` map's base slot, from the artifact the hub was deployed from. */
export function hubTokenOfSlot(): Fr {
	return hubSlot("token_of")
}

/**
 * The hub's binding for an ERC-20 without a wallet: the address sits first in the `WithHash`
 * the map's `PublicImmutable` packs, so the entry's own slot holds it, and zero — the value an
 * unwritten slot reads as — means unregistered, since the hub never binds to the zero address.
 */
export async function hubBindingAt(node: PublicStorageReader, hub: string, erc20: string): Promise<string | undefined> {
	const slot = await deriveStorageSlotInMap(hubTokenOfSlot(), EthAddress.fromString(erc20))
	const value = await node.getPublicStorageAt("latest", AztecAddress.fromStringUnsafe(hub), slot)
	return value.isZero() ? undefined : value.toString()
}

/**
 * The ASP registry the hub passes to its tokens, read as `hubBindingAt` reads a binding: the address
 * sits first in its `PublicImmutable`'s `WithHash`. Zero for a generation without checked spends.
 * Meaningful only for a hub of the committed artifact's class, whose layout names the slot.
 */
export async function hubRegistryAt(node: PublicStorageReader, hub: string): Promise<Fr> {
	const slot = hubSlot("registry")
	return node.getPublicStorageAt("latest", AztecAddress.fromStringUnsafe(hub), slot)
}

/** The words a hub keeps for its TEE registry and that registry's L2 recipient: both zero for a hub with no TEE. */
export type HubTeeWords = { teeRegistry: Fr; teeL2Recipient: Fr }

/**
 * The TEE registry and L2 recipient a token's discovery reads from its hub, read as `hubBindingAt` reads a binding:
 * each value sits first in its `PublicImmutable`'s `WithHash`. Words come back whole, so a word wider than an L1
 * address equals none. Meaningful only for a hub of the committed artifact's class, whose layout names the slots.
 */
export async function hubTeeAt(node: PublicStorageReader, hub: string): Promise<HubTeeWords> {
	const at = AztecAddress.fromStringUnsafe(hub)
	const [teeRegistry, teeL2Recipient] = await Promise.all(
		[hubSlot("tee_registry"), hubSlot("tee_l2_recipient")].map((slot) => node.getPublicStorageAt("latest", at, slot)),
	)
	return { teeRegistry: teeRegistry as Fr, teeL2Recipient: teeL2Recipient as Fr }
}

/** Whether `words` are the hub's TEE pair `expected` names, as hex; zero for both means a hub with no TEE. */
export function hubTeeIs(words: HubTeeWords, expected: { teeRegistry: string; teeL2Recipient: string }): boolean {
	return (
		words.teeRegistry.toBigInt() === BigInt(expected.teeRegistry) && words.teeL2Recipient.toBigInt() === BigInt(expected.teeL2Recipient)
	)
}

/**
 * The portal the hub records for an L2 token, read as `hubBindingAt` reads a binding: the L1 sender
 * its claim consumes from and the portal its exits pay through. Undefined when it records none; a
 * word wider than an address comes back whole, so it equals no portal. The slot comes from this
 * tree's hub layout: a hub that keeps the entry elsewhere reads as a mismatch, the right answer for a
 * hub this tree cannot drive, and the read does not establish the hub's class.
 */
export async function hubPortalAt(node: PublicStorageReader, hub: string, token: string): Promise<string | undefined> {
	const slot = await deriveStorageSlotInMap(hubSlot("portal_of"), AztecAddress.fromStringUnsafe(token))
	const value = await node.getPublicStorageAt("latest", AztecAddress.fromStringUnsafe(hub), slot)
	const word = value.toBigInt()
	if (word === 0n) return undefined
	return word < 2n ** 160n ? EthAddress.fromField(value).toString() : value.toString()
}

/** The hub's binding for an ERC-20, or undefined when it has not registered it. */
export async function hubTokenFor(hub: ContractBase, erc20: string, from: string): Promise<string | undefined> {
	const r = (await hub.methods
		.token_for(EthAddress.fromString(erc20))
		.simulate({ from: AztecAddress.fromStringUnsafe(from) } as never)) as { result?: unknown }
	const addr = String(r.result ?? r)
	return addr.toLowerCase() === ZERO_FIELD ? undefined : addr
}
