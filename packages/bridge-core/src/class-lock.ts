/** Whether an instance holds the class-update lock the hub, token and ASP registry constructors set. */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { ProtocolContractAddress } from "@aztec-labs/protocol-contracts"
import { DelayedPublicMutableValues, DelayedPublicMutableValuesWithHash } from "@aztec-labs/stdlib/delayed-public-mutable"
import type { PublicStorageReader } from "./hub-l2"

/** `UPDATE_DELAY` of `asp_registry/src/update_lock.nr`: about ten years. */
export const UPDATE_DELAY = 315_360_000n

/**
 * Throws unless `instance`'s entry in the protocol's instance registry holds `UPDATE_DELAY` as its latest
 * scheduled delay and no class update was ever scheduled. No clock is needed: an increase applies when it is
 * scheduled and a decrease only after the difference, so a latest delay of `UPDATE_DELAY` is never shorter
 * than it while in force. `what` names the instance in the error.
 */
export async function assertClassLocked(node: PublicStorageReader, instance: string, what: string): Promise<void> {
	const address = AztecAddress.fromStringUnsafe(instance)
	const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(address)
	const { svc, sdc } = await DelayedPublicMutableValues.readFromTree(delayedPublicMutableSlot, (slot) =>
		node.getPublicStorageAt("latest", ProtocolContractAddress.ContractInstanceRegistry, slot),
	)
	if (sdc.post !== UPDATE_DELAY)
		throw new Error(`${what} ${instance}: update delay ${sdc.post ?? "unset"}, not the constructor's ${UPDATE_DELAY}`)
	if (!svc.isEmpty()) throw new Error(`${what} ${instance}: a class update is scheduled`)
}
