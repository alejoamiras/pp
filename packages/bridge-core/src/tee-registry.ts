import type { Address, PublicClient } from "viem"
import { TEE_REGISTRY_ABI } from "./factory-abi"

export type TeeRegistryReader = Pick<PublicClient, "getContractEvents" | "readContract">

/**
 * The first key `registry` still holds, in the order its `TEEAdded` logs name them. A generation's registry is fixed
 * when it deploys and every exit it pays, a ragequit included, needs a co-signature by a key that registry holds, so a
 * deploy bound to a registry holding none could pay no exit until an enclave registers.
 * Reads the registry's logs from block 0 in one request, which a public RPC may cap.
 * @throws Error when no logged key is still registered, or a read fails
 */
export async function registeredTee(l1: TeeRegistryReader, registry: Address): Promise<Address> {
	const added = await l1.getContractEvents({ address: registry, abi: TEE_REGISTRY_ABI, eventName: "TEEAdded", fromBlock: 0n })
	for (const { args } of added) {
		const tee = args.tee
		if (tee && (await l1.readContract({ address: registry, abi: TEE_REGISTRY_ABI, functionName: "isTeeRegistered", args: [tee] })))
			return tee
	}
	throw new Error(`the enclave registry ${registry} holds no registered key, so a generation bound to it could pay no exit`)
}
