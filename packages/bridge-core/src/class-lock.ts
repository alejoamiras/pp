/** Whether an instance holds the class-update lock the hub, token and ASP registry constructors set. */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { ProtocolContractAddress } from "@aztec-labs/protocol-contracts"
import { DelayedPublicMutableValues, DelayedPublicMutableValuesWithHash } from "@aztec-labs/stdlib/delayed-public-mutable"
import type { PublicStorageReader } from "./hub-l2"

/** `UPDATE_DELAY` of `asp_registry/src/update_lock.nr`: about ten years. */
export const UPDATE_DELAY = 315_360_000n

/**
 * Why `instance` lacks the class-update lock, or undefined when it holds it: its entry in the protocol's instance
 * registry must hold `UPDATE_DELAY` as its latest scheduled delay, and no class update can ever have been scheduled. No
 * clock is needed: an increase applies when it is scheduled and a decrease only after the difference, so a latest delay
 * of `UPDATE_DELAY` is never shorter than it while in force.
 */
export async function classLockFault(node: PublicStorageReader, instance: string): Promise<string | undefined> {
	const address = AztecAddress.fromStringUnsafe(instance)
	const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(address)
	const { svc, sdc } = await DelayedPublicMutableValues.readFromTree(delayedPublicMutableSlot, (slot) =>
		node.getPublicStorageAt("latest", ProtocolContractAddress.ContractInstanceRegistry, slot),
	)
	if (sdc.post !== UPDATE_DELAY) return `update delay ${sdc.post ?? "unset"}, not the constructor's ${UPDATE_DELAY}`
	if (!svc.isEmpty()) return "a class update is scheduled"
	return undefined
}

/** Throws {@link classLockFault}'s reason, prefixed with `what` and `instance`. */
export async function assertClassLocked(node: PublicStorageReader, instance: string, what: string): Promise<void> {
	const fault = await classLockFault(node, instance)
	if (fault) throw new Error(`${what} ${instance}: ${fault}`)
}
