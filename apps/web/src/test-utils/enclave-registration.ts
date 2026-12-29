/** The leaf of the enclave's registration message in the L1→L2 tree, as the fakes' registry answers it. */
export const REGISTRATION_LEAF = 5n

/** An L1 reader whose enclave registry answers every `$registrationMessages` read with a message at `REGISTRATION_LEAF`. */
export const registryReads = { readContract: async () => [`0x${"11".repeat(32)}`, REGISTRATION_LEAF] } as never

/** A block's state whose L1→L2 tree's next leaf is `next`: past the registration's by default. */
export const treeState = (next = REGISTRATION_LEAF + 1n) => ({ l1ToL2MessageTree: { nextAvailableLeafIndex: Number(next) } })
