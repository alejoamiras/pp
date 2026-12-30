import type { PublicClient } from "viem"

/** The leaf of the enclave's registration message in the L1→L2 tree, as the fakes' registry answers it. */
export const REGISTRATION_LEAF = 5n

/**
 * An L1 reader whose enclave registry `teeRegistry` holds `tee`'s registration message at `REGISTRATION_LEAF`; a read of
 * another contract, function or enclave fails.
 */
export const registryReads = (teeRegistry: string, tee: string): Pick<PublicClient, "readContract"> =>
	({
		readContract: async (call: { address: string; functionName: string; args?: readonly unknown[] }) => {
			if (call.address !== teeRegistry || call.functionName !== "$registrationMessages" || call.args?.[0] !== tee)
				throw new Error(`the fake registry holds ${tee} at ${teeRegistry} only`)
			return [`0x${"11".repeat(32)}`, REGISTRATION_LEAF]
		},
	}) as never

/** A block's state whose L1→L2 tree's next leaf is `next`: past the registration's by default. */
export const treeState = (next = REGISTRATION_LEAF + 1n) => ({ l1ToL2MessageTree: { nextAvailableLeafIndex: Number(next) } })
