import { afterEach, expect, it, vi } from "vitest"
import { withSendLog } from "./common"

afterEach(() => void vi.restoreAllMocks())

it("names the send log after a step that may have sent fails, and rethrows the step's own error", async () => {
	const lines: string[] = []
	vi.spyOn(process.stderr, "write").mockImplementation((s) => {
		lines.push(String(s))
		return true
	})
	const failure = new Error("the deposit reverted")
	await expect(withSendLog("/runs/seed/send-path.jsonl", () => Promise.reject(failure))).rejects.toBe(failure)
	expect(lines).toEqual([
		"this run may have sent transactions before it failed; the send log /runs/seed/send-path.jsonl holds each one's hash\n",
	])
	lines.length = 0
	expect(await withSendLog("/runs/seed/send-path.jsonl", async () => 7)).toBe(7)
	expect(lines).toEqual([])
})
