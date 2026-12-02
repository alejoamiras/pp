import { boundedHttp } from "@pp/l1-http"
import { createPublicClient } from "viem"
import type { L1Block } from "./decide"
import { fixed } from "./error-text"

/**
 * How long one attempt at the bot's L1 reads may run, its body included. They are block headers without transactions,
 * 5.5 to 15.1 KB of JSON over eight testnet blocks measured (69 B per transaction hash; a 200M-gas block of plain
 * transfers would be about 660 KB), and one call's 32-byte word. 10 s carries 15 KB at 12 kbit/s and 660 KB at
 * 530 kbit/s. A read that never answers fails its tick at its step after about 41 s (55 s at most when error answers name
 * a Retry-After), and the next tick follows within `IDLE_TICK_MS`, inside the 300 s heartbeat.
 */
export const L1_READ_TIMEOUT_MS = 10_000

/**
 * The bot's L1 reader. CCIP-read off: a contract another party controls must not answer a read with a URL to fetch. A
 * redirect is refused, as at every operator endpoint: it would take the reads off the endpoint named.
 */
export const l1Client = (rpc: string) =>
	createPublicClient({ transport: boundedHttp(rpc, { timeout: L1_READ_TIMEOUT_MS, redirect: "error" }), ccipRead: false })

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
