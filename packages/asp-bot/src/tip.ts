import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { Hex } from "@pp/label-paths"
import type { AztecTip } from "./loop"

/**
 * The checkpointed tip, its number and hash from one `getChainTips` answer and its time from the header that
 * hashes to that hash. Reading the number and then the block at that number can pair the number with the hash
 * of a block that replaced a pruned one, which is not checkpointed; so can the node's by-hash lookup, which
 * resolves the hash to a height and then reads that height.
 */
export async function checkpointedTip(node: Pick<AztecNode, "getChainTips" | "getBlockData">): Promise<AztecTip> {
	const tips = await node.getChainTips()
	const { number, hash } = tips.checkpointed.block
	const at = BlockHash.fromString(hash)
	const header = (await node.getBlockData({ hash: at }))?.header
	if (!header || !(await header.hash()).equals(at) || header.getBlockNumber() !== Number(number)) {
		throw new Error(`node: no block ${hash} at ${number}`)
	}
	const tip: AztecTip = { number: Number(number), hash: at.toString() as Hex, time: header.globalVariables.timestamp }
	const proven = tips.proven.block
	// Unverified here: the birth reader keeps it only once it is proven in the checkpointed block's archive.
	if (Number(proven.number) > 0) tip.proven = { number: Number(proven.number), hash: proven.hash.toString() }
	return tip
}
