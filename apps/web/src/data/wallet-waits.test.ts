import { describe, expect, test } from "vitest"
import { walletWaits } from "./wallet-waits"

describe("wallet calls a person must act on", () => {
	test("each counts from its start until it settles either way, the oldest first, and its answer or error passes through", async () => {
		let now = 0
		const waits = walletWaits({ now: () => now })
		let changes = 0
		waits.subscribe(() => changes++)
		let answer = (_: string) => {}
		let fail = (_: Error) => {}
		const asked = waits.track("ethereum", () => new Promise<string>((r) => (answer = r)))
		now = 5
		const signing = waits.track("aztec", () => new Promise<string>((_, j) => (fail = j)))
		const first = waits.oldest()
		expect(first).toEqual({ wallet: "ethereum", since: 0 })

		fail(new Error("declined"))
		await expect(signing).rejects.toThrow("declined")
		expect(waits.oldest()).toBe(first)
		answer("0xab")
		expect(await asked).toBe("0xab")
		expect([waits.oldest(), changes]).toEqual([null, 4])
	})
})
