import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"

export const isField = (v: bigint) => v >= 0n && v < Fr.MODULUS
export const WORD = /^0x[0-9a-fA-F]{64}$/
/** One past the last leaf of the L1→L2 message tree. */
const LEAF_INDEX_LIMIT = 1n << BigInt(L1_TO_L2_MSG_TREE_HEIGHT)
export const isLeafIndex = (i: bigint) => i >= 0n && i < LEAF_INDEX_LIMIT
