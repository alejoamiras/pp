import { afterEach, expect, it, vi } from "vitest"
import { logDetail, withSendLog } from "./common"

afterEach(() => void vi.restoreAllMocks())

it("names the send log after a step that may have sent fails, and rethrows the step's own error", async () => {
	const lines: string[] = []
	vi.spyOn(process.stderr, "write").mockImplementation((s) => {
		lines.push(String(s))
		return true
	})
	const failure = new Error("the deposit reverted")
	await expect(withSendLog("/runs/seed/send-path.jsonl", () => Promise.reject(failure))).rejects.toBe(failure)
	expect(lines).toEqual(["if this run sent any transaction before it failed, the send log /runs/seed/send-path.jsonl holds its hash\n"])
	lines.length = 0
	expect(await withSendLog("/runs/seed/send-path.jsonl", async () => 7)).toBe(7)
	expect(lines).toEqual([])
})

it("logs a failure's lines after the first, each made safe, and nothing for a one-line failure", () => {
	const lines: string[] = []
	vi.spyOn(process.stderr, "write").mockImplementation((s) => {
		lines.push(String(s))
		return true
	})
	logDetail(new Error("forge build exited 1\nError: \u001b[31mcompile failed\r\nThen: the relay did not stop"))
	logDetail(new Error("one line"))
	logDetail("not an error\nsecond")
	expect(lines).toEqual(["  Error: ?[31mcompile failed\n", "  Then: the relay did not stop\n"])
})
