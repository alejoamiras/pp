import { FinalizedBlocks, type FinalizedRead, finalizedBlock } from "@pp/l1-http"
import { toHex } from "viem"
import { expect, it } from "vitest"

it("reads the finalized block once per head above every head before, never past the head, and a miss until a higher head", async () => {
	const answers: unknown[] = [new Error("invalid block tag"), { number: toHex(0x90n) }, { number: toHex(0x200n) }]
	let reads = 0
	const read: FinalizedRead = async () => {
		const a = answers[reads++]
		if (a instanceof Error) throw a
		return a
	}
	const blocks = new FinalizedBlocks()
	expect(await blocks.at(read, 0x100n)).toBeUndefined()
	expect(await blocks.at(read, 0x100n)).toBeUndefined()
	expect(await blocks.at(read, 0xf0n)).toBeUndefined()
	expect(await blocks.at(read, 0x101n)).toBe(0x90n)
	expect(await blocks.at(read, 0x80n)).toBe(0x80n)
	expect(await blocks.at(read, 0x102n)).toBe(0x102n)
	expect(reads).toBe(3)
	expect(await finalizedBlock(async () => null)).toBeUndefined()
	expect(await finalizedBlock(async () => ({ number: null }))).toBeUndefined()
})
