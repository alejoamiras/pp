import { Fr } from "@aztec-labs/aztec.js/fields"
import { tokenBridgeHubArtifact } from "@pp/bridge-core/artifacts"
import { NO_HUB_TEE } from "@pp/bridge-spec/aztec/hub-address"
import type { HubTee } from "../data/adapters/aztec"

type StorageRead = (block: unknown, contract: { toString(): string }, slot: Fr) => Promise<Fr>

const slotOf = (name: "tee_registry" | "tee_l2_recipient"): string => {
	const slot = tokenBridgeHubArtifact.storageLayout[name]?.slot
	if (!slot) throw new Error(`the hub artifact declares no ${name} storage`)
	return slot.toString()
}

/** A node that serves no storage but the hub's: the read fails, as a fee payer's balance read the send goes on without. */
const NO_STORAGE: StorageRead = () => Promise.reject(new Error("no public storage but the hub's"))

/**
 * A node's `getPublicStorageAt` where `hub` holds `tee`, unchecked by default: `hub`'s TEE slots answer its pair and its
 * other slots zero; every other contract's read is `rest`'s, so a mock passed as `rest` never sees a read of the hub.
 */
export function hubStorage(hub: string, rest: StorageRead = NO_STORAGE, tee: HubTee = NO_HUB_TEE): StorageRead {
	const words = new Map([
		[slotOf("tee_registry"), tee.teeRegistry],
		[slotOf("tee_l2_recipient"), tee.teeL2Recipient],
	])
	const at = BigInt(hub)
	return async (block, contract, slot) =>
		BigInt(contract.toString()) === at ? new Fr(BigInt(words.get(slot.toString()) ?? 0)) : rest(block, contract, slot)
}
