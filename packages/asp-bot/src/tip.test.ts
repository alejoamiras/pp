import { BlockHash } from "@aztec-labs/stdlib/block"
import { describe, expect, it } from "vitest"
import { checkpointedTip, publishBlock } from "./tip"

const hashOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

/** A header that hashes to `id` at height `number`. */
const header = (id: number, number: number, timestamp: bigint) => ({
	hash: async () => BlockHash.fromString(hashOf(id)),
	getBlockNumber: () => number,
	globalVariables: { timestamp },
})

describe("the checkpointed tip", () => {
	// Block 10 as the tips answer names it, and a block 10′ that a prune put at the same height since.
	const tips = async (proven = 0) => ({
		checkpointed: { block: { number: 10, hash: hashOf(0xa10) }, checkpoint: { number: 4, hash: hashOf(0xc4) } },
		proven: { block: { number: proven, hash: hashOf(0xa00 + proven) } },
	})

	it("pairs a number with its own block's hash and time, and passes on the proven tip of the same answer once there is one", async () => {
		const asked: string[] = []
		const node = (proven: number) => ({
			getChainTips: () => tips(proven),
			getBlockData: async (p: { hash: BlockHash }) => {
				asked.push(p.hash.toString())
				return { header: header(0xa10, 10, 1_000n) }
			},
		})
		expect(await checkpointedTip(node(0) as never)).toEqual({
			number: 10,
			hash: hashOf(0xa10),
			time: 1_000n,
			checkpoint: { number: 4, hash: hashOf(0xc4) },
		})
		expect(asked).toEqual([hashOf(0xa10)])
		expect((await checkpointedTip(node(8) as never)).proven).toEqual({ number: 8, hash: hashOf(0xa08) })
	})

	it("fails the tick rather than take a pruned block's replacement, or no block", async () => {
		const failing = `node: no block ${hashOf(0xa10)} at 10`
		// The by-hash lookup resolved the height before the prune and read the replacement after it.
		for (const answer of [{ header: header(0xb10, 10, 2_000n) }, { header: header(0xa10, 11, 2_000n) }, undefined]) {
			await expect(checkpointedTip({ getChainTips: tips, getBlockData: async () => answer } as never)).rejects.toThrow(failing)
		}
	})

	it("refuses a tips hash that is not 32 bytes of hex in fixed words, and keeps the others in lower case", async () => {
		const text = "https://key@node.example/ answered"
		const block = { number: 10, hash: hashOf(0xa10) }
		const node = (checkpointed: unknown, proven = { number: 0, hash: hashOf(0) }) => ({
			getChainTips: async () => ({ checkpointed, proven: { block: proven } }),
			getBlockData: async () => ({ header: header(0xa10, 10, 1_000n) }),
		})
		const cases: [unknown, unknown, string][] = [
			[{ block: { ...block, hash: text }, checkpoint: { number: 4, hash: hashOf(0xc4) } }, undefined, "checkpointed block's"],
			[{ block, checkpoint: { number: 4, hash: text } }, undefined, "checkpoint's"],
			[{ block, checkpoint: { number: 4, hash: hashOf(0xc4) } }, { number: 8, hash: text }, "proven block's"],
		]
		for (const [checkpointed, proven, what] of cases) {
			const failed = checkpointedTip(node(checkpointed, proven as never) as never)
			await expect(failed).rejects.toThrow(`node: the ${what} hash in its chain tips is not 32 bytes of hex`)
		}
		const upper = {
			block: { ...block, hash: hashOf(0xa10).toUpperCase().replace("0X", "0x") },
			checkpoint: { number: 4, hash: `0x${"C4".padStart(64, "0")}` },
		}
		const tip = await checkpointedTip(node(upper, { number: 8, hash: hashOf(0xa08).toUpperCase().replace("0X", "0x") }) as never)
		expect([tip.hash, tip.checkpoint.hash, tip.proven?.hash]).toEqual([hashOf(0xa10), hashOf(0xc4), hashOf(0xa08)])
	})
})

describe("the Ethereum block of the tip's checkpoint", () => {
	const tip = { number: 10, hash: hashOf(0xa10) as `0x${string}`, time: 1_000n, checkpoint: { number: 4, hash: hashOf(0xc4) } }
	const published = { published: true, blockNumber: 91n, timestamp: 1_000n, blockHash: hashOf(0xe91) }
	const answer = (over: Record<string, unknown> = {}, id = 0xc4) => ({
		header: { hash: async () => BlockHash.fromString(hashOf(id)) },
		startBlock: 9,
		blockCount: 3,
		l1: published,
		...over,
	})

	it("asks for the tip's own checkpoint with its publish data, and returns that Ethereum block wherever the tip sits in it", async () => {
		const asked: unknown[] = []
		const node = (a: unknown) => ({
			getCheckpoint: async (...args: unknown[]) => {
				asked.push(args)
				return a
			},
		})
		// Inside, first and last, and alone.
		for (const a of [answer(), answer({ startBlock: 10 }), answer({ blockCount: 2 }), answer({ startBlock: 10, blockCount: 1 })]) {
			expect(await publishBlock(node(a) as never, tip)).toBe(91n)
		}
		expect(asked[0]).toEqual([{ number: 4 }, { includeL1PublishInfo: true }])
	})

	it("fails the tick when the checkpoint is missing, replaced, does not hold the tip, or names no Ethereum block", async () => {
		const failing = `node: no Ethereum block for checkpoint 4 ${hashOf(0xc4)} holding block 10`
		const answers = [
			undefined,
			// A prune put another checkpoint at number 4 that also holds height 10, published later.
			answer({ l1: { ...published, blockNumber: 300n } }, 0xc5),
			answer({ startBlock: 11 }),
			answer({ blockCount: 1 }),
			answer({ startBlock: 10, blockCount: 0 }),
			answer({ l1: { published: false } }),
			answer({ l1: undefined }),
		]
		for (const a of answers) await expect(publishBlock({ getCheckpoint: async () => a } as never, tip)).rejects.toThrow(failing)
	})
})
