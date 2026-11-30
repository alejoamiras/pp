import type { BlockHash } from "@aztec-labs/stdlib/block"
import { describe, expect, it } from "vitest"
import { checkpointedTip } from "./tip"

const hashOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

describe("the checkpointed tip", () => {
	it("pairs a number with its own block's hash and time, never with a block that replaced it", async () => {
		// Block 10 as the tips answer names it, and a block 10′ that a prune put at the same height since.
		const asked: unknown[] = []
		const node = {
			getChainTips: async () => ({ checkpointed: { block: { number: 10, hash: hashOf(0xa10) } } }),
			getBlockData: async (p: unknown) => {
				asked.push(p)
				const { hash } = p as { hash?: BlockHash }
				if (hash?.toString() === hashOf(0xa10)) return { header: { globalVariables: { timestamp: 1_000n } } }
				return { header: { globalVariables: { timestamp: 2_000n } } }
			},
			getBlockNumber: async () => 10,
		}
		expect(await checkpointedTip(node as never)).toEqual({ number: 10, hash: hashOf(0xa10), time: 1_000n })
		expect(asked.map((p) => (p as { hash: BlockHash }).hash.toString())).toEqual([hashOf(0xa10)])
		// Pruned since the tips answer: the tick fails rather than pair the number with another block.
		await expect(checkpointedTip({ ...node, getBlockData: async () => undefined } as never)).rejects.toThrow(
			`node: no block ${hashOf(0xa10)}`,
		)
	})
})
