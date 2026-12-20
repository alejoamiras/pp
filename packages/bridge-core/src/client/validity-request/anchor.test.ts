import { describe, expect, it } from "vitest"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { type AnchorNode, S1_ANCHOR_MARGIN, S1AnchorStale, s1Anchor, s1AnchorNumber, withS1Anchor } from "./anchor"

const STALE = new Error("Assertion failed: Last archive block number is smaller than the block number we want to prove against")
const MISMATCH = new Error("Assertion failed: S1 anchor not in this transaction's archive")

describe("the S1 anchor a page picks", () => {
	it("sits the margin behind the node's tip, never below block 1", () => {
		expect(S1_ANCHOR_MARGIN).toBe(2)
		expect(s1AnchorNumber(100, S1_ANCHOR_MARGIN)).toBe(98)
		expect(s1AnchorNumber(2, S1_ANCHOR_MARGIN)).toBe(1)
	})

	it("is the header the node holds at that number, and a header of another number is refused", async () => {
		const node = (answer: number) =>
			({
				getBlockNumber: async () => 40,
				getBlockData: async ({ number }: { number: number }) => ({ header: headerAt(number === 38 ? answer : number) }),
			}) as unknown as AnchorNode
		expect((await s1Anchor(node(38))).getBlockNumber()).toBe(38)
		await expect(s1Anchor(node(37))).rejects.toThrow(/no header at block 38/)
	})

	it("moves forward to the first block whose L1→L2 tree holds every leaf the request proves, and never past the tip", async () => {
		// Block n's tree holds 4n leaves: leaf 151 first appears at block 38, leaf 155 at block 39.
		const node = {
			getBlockNumber: async () => 40,
			getBlockData: async ({ number }: { number: number }) => ({ header: headerAt(number, 4 * number) }),
		} as unknown as AnchorNode
		expect((await s1Anchor(node, 2, [12n, 151n])).getBlockNumber()).toBe(38)
		expect((await s1Anchor(node, 8, [155n, 3n])).getBlockNumber()).toBe(39)
		await expect(s1Anchor(node, 2, [160n])).rejects.toMatchObject({ code: "MESSAGE_NOT_IN_ANCHOR" })
	})

	it("fails a send once, in plain words, when the wallet cannot prove it or does not hold the claims' messages yet, and asks for nothing again", async () => {
		const BEHIND = new Error("No L1 to L2 message found for message hash 0x0a")
		for (const cause of [STALE, MISMATCH, new Error("wrapped", { cause: BEHIND })]) {
			let sends = 0
			const failure = withS1Anchor(async () => {
				sends++
				throw cause
			})
			await expect(failure).rejects.toBeInstanceOf(S1AnchorStale)
			await expect(failure).rejects.toThrow(/nothing was sent.*no funds moved.*finish syncing.*try again/is)
			await expect(failure).rejects.toMatchObject({ cause })
			expect(sends).toBe(1)
		}
		expect(await withS1Anchor(async () => "landed")).toBe("landed")
	})

	it("passes any other failure through as it is, a message another claim already consumed included", async () => {
		for (const other of [
			new Error("No non-nullified L1 to L2 message found for message hash 0x0a"),
			new Error("the enclave signer refused: CAP_REACHED"),
		]) {
			let sends = 0
			await expect(
				withS1Anchor(async () => {
					sends++
					throw other
				}),
			).rejects.toBe(other)
			expect(sends).toBe(1)
		}
	})
})

function headerAt(number: number, leaves = 0): BlockHeader {
	const h = BlockHeader.empty()
	h.globalVariables.blockNumber = number as typeof h.globalVariables.blockNumber
	Object.assign(h.state.l1ToL2MessageTree, { nextAvailableLeafIndex: leaves })
	return h
}
