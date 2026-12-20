import { describe, expect, it } from "vitest"
import { LAG_POLLS, retryableRead, reread } from "./reread"

describe("a read pinned to a block hash", () => {
	it("re-reads only a block or header a backend lacks, at most LAG_POLLS times, and rethrows the last miss", async () => {
		let n = 0
		const miss = async () => {
			n++
			throw new Error("unknown block")
		}
		await expect(reread(miss, 0)).rejects.toThrow(/unknown block/)
		expect(n).toBe(LAG_POLLS)
		for (const [text, again] of [
			["execution reverted: block not found", false],
			["requested block 0x9b is not currently canonical", true],
			["timeout", false],
		] as const) {
			const err = Object.assign(new Error(text), text.startsWith("execution") ? { name: "ContractFunctionRevertedError" } : {})
			expect([text, retryableRead(err)]).toEqual([text, again])
		}
	})
})
