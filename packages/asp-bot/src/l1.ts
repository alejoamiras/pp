import type { L1Block } from "./decide"
import { fixed } from "./error-text"

export type L1Tag = "latest" | "safe" | "finalized"

export type BlockSource = { head(tag: L1Tag): Promise<L1Block>; at(number: bigint): Promise<L1Block> }

export const MAX_WALK_BACK = 256

/**
 * The newest Ethereum block at or below `tag` and at or below block `maxNumber` whose time is not after Aztec's
 * block time `aztecTime`: the registry refuses a `root_time` in its future. `maxNumber` is the block that carried
 * the pinned Aztec block's checkpoint, so however many blocks follow it, the walk starts there. `null` when none
 * lies within `MAX_WALK_BACK` blocks. Throws when the source answers another height than the one asked for, so
 * neither bound can be stepped over by a misreported number.
 */
export async function selectBlock(src: BlockSource, tag: L1Tag, aztecTime: bigint, maxNumber: bigint): Promise<L1Block | null> {
	let block = await src.head(tag)
	if (block.number > maxNumber) block = await blockAt(src, maxNumber)
	for (let steps = 0; block.timestamp > aztecTime; steps++) {
		if (steps === MAX_WALK_BACK || block.number === 0n) return null
		block = await blockAt(src, block.number - 1n)
	}
	return block
}

async function blockAt(src: BlockSource, number: bigint): Promise<L1Block> {
	const block = await src.at(number)
	if (block.number !== number) throw fixed(new Error(`l1: asked for block ${number}, answered ${block.number}`))
	return block
}
