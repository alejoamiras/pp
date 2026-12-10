import { EventSelector } from "@aztec-labs/aztec.js/abi"
import { expect, it, onTestFinished, vi } from "vitest"
import { liveBirthLogs } from "./watch"

// The ShieldDebited event is computed once per process, so this file owns its first computation.
it("computes the ShieldDebited event again after a first computation that failed, then keeps it", async () => {
	const select = vi.spyOn(EventSelector, "fromSignature").mockRejectedValueOnce(new Error("the hashing backend failed to start"))
	onTestFinished(() => select.mockRestore())
	const node = { getBlockData: async () => ({}), getPublicLogsByTags: async () => [[]] }
	const io = liveBirthLogs(node as never, `0x${"0b".repeat(32)}`, { number: 40, hash: `0x${"0a".repeat(32)}` }).shields
	await expect(io.page(40, undefined)).rejects.toThrow("the hashing backend failed to start")
	expect(await io.page(40, undefined)).toMatchObject({ count: 0 })
	expect(await io.page(40, undefined)).toMatchObject({ count: 0 })
	expect(select).toHaveBeenCalledTimes(2)
})
