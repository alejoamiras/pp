import { BlockHash } from "@aztec-labs/stdlib/block"
import { describe, expect, it } from "vitest"
import { checkpointedTip } from "./tip"

const hashOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

/** A header that hashes to `id` at height `number`. */
const header = (id: number, number: number, timestamp: bigint) => ({
	hash: async () => BlockHash.fromString(hashOf(id)),
	getBlockNumber: () => number,
	globalVariables: { timestamp },
})

describe("the checkpointed tip", () => {
	// Block 10 as the tips answer names it, and a block 10′ that a prune put at the same height since.
	const tips = async () => ({ checkpointed: { block: { number: 10, hash: hashOf(0xa10) } } })

	it("pairs a number with its own block's hash and time", async () => {
		const asked: string[] = []
		const node = {
			getChainTips: tips,
			getBlockData: async (p: { hash: BlockHash }) => {
				asked.push(p.hash.toString())
				return { header: header(0xa10, 10, 1_000n) }
			},
		}
		expect(await checkpointedTip(node as never)).toEqual({ number: 10, hash: hashOf(0xa10), time: 1_000n })
		expect(asked).toEqual([hashOf(0xa10)])
	})

	it("fails the tick rather than take a pruned block's replacement, or no block", async () => {
		const failing = `node: no block ${hashOf(0xa10)} at 10`
		// The by-hash lookup resolved the height before the prune and read the replacement after it.
		for (const answer of [{ header: header(0xb10, 10, 2_000n) }, { header: header(0xa10, 11, 2_000n) }, undefined]) {
			await expect(checkpointedTip({ getChainTips: tips, getBlockData: async () => answer } as never)).rejects.toThrow(failing)
		}
	})
})
