import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { Hex } from "@pp/label-paths"
import type { AztecTip } from "./loop"

/**
 * The checkpointed tip, its number and hash from one `getChainTips` answer and its time read by that hash.
 * Reading the number and then the block at that number can pair the number with the hash of a block that
 * replaced a pruned one, which is not checkpointed.
 */
export async function checkpointedTip(node: Pick<AztecNode, "getChainTips" | "getBlockData">): Promise<AztecTip> {
	const { number, hash } = (await node.getChainTips()).checkpointed.block
	const at = BlockHash.fromString(hash)
	const data = await node.getBlockData({ hash: at })
	if (!data) throw new Error(`node: no block ${hash}`)
	return { number: Number(number), hash: at.toString() as Hex, time: data.header.globalVariables.timestamp }
}
