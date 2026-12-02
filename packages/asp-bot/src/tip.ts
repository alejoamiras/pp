import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { CheckpointNumber } from "@aztec-labs/foundation/branded-types"
import { BlockHash } from "@aztec-labs/stdlib/block"
import type { Hex } from "@pp/label-paths"
import type { AztecTip } from "./loop"
import { fixed } from "./error-text"

const HASH = /^0x[0-9a-f]{64}$/i

/** `hash` in lower case, once it is 32 bytes of hex: the node's tips schema leaves these hashes unchecked strings. */
function hashOf(hash: string, what: string): string {
	if (!HASH.test(hash)) throw fixed(new Error(`node: the ${what} hash in its chain tips is not 32 bytes of hex`))
	return hash.toLowerCase()
}

/**
 * The checkpointed tip, its number, hash and checkpoint from one `getChainTips` answer and its time from the
 * header that hashes to that hash. Reading the number and then the block at that number can pair the number
 * with the hash of a block that replaced a pruned one, which is not checkpointed; so can the node's by-hash
 * lookup, which resolves the hash to a height and then reads that height.
 */
export async function checkpointedTip(node: Pick<AztecNode, "getChainTips" | "getBlockData">): Promise<AztecTip> {
	const tips = await node.getChainTips()
	const { block, checkpoint } = tips.checkpointed
	const at = BlockHash.fromString(hashOf(block.hash, "checkpointed block's"))
	const header = (await node.getBlockData({ hash: at }))?.header
	if (!header || !(await header.hash()).equals(at) || header.getBlockNumber() !== Number(block.number)) {
		throw fixed(new Error(`node: no block ${at} at ${block.number}`))
	}
	const tip: AztecTip = {
		number: Number(block.number),
		hash: at.toString() as Hex,
		time: header.globalVariables.timestamp,
		checkpoint: { number: Number(checkpoint.number), hash: hashOf(checkpoint.hash, "checkpoint's") },
	}
	const proven = tips.proven.block
	// Unverified here: the birth reader keeps it only once it is proven in the checkpointed block's archive.
	if (Number(proven.number) > 0) tip.proven = { number: Number(proven.number), hash: hashOf(proven.hash, "proven block's") }
	return tip
}

/**
 * The Ethereum block that carried `tip`'s checkpoint, by the node's own view of Ethereum. Throws when the node
 * has no such checkpoint, answers another one at its number (as after a prune), places `tip` outside it, or
 * names no Ethereum block for it: the bound it gives the posted block number is never skipped.
 */
export async function publishBlock(node: Pick<AztecNode, "getCheckpoint">, tip: AztecTip): Promise<bigint> {
	const { number, hash } = tip.checkpoint
	const c = await node.getCheckpoint({ number: CheckpointNumber(number) }, { includeL1PublishInfo: true })
	const same = c !== undefined && (await c.header.hash()).toString().toLowerCase() === hash
	const holds = same && c.startBlock <= tip.number && tip.number < c.startBlock + c.blockCount
	if (!holds || !c.l1?.published)
		throw fixed(new Error(`node: no Ethereum block for checkpoint ${number} ${hash} holding block ${tip.number}`))
	return c.l1.blockNumber
}
