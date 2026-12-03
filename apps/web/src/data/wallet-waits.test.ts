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

		const declined = Object.assign(new Error("declined"), { code: 4001, data: { by: "user" } })
		fail(declined)
		await expect(signing).rejects.toBe(declined)
		expect(waits.oldest()).toBe(first)
		answer("0xab")
		expect(await asked).toBe("0xab")
		expect([waits.oldest(), changes]).toEqual([null, 4])
	})

	test("calls once, and a synchronous throw or an answer that is no promise comes back as it came, with nothing left counted", () => {
		const waits = walletWaits({ now: () => 0 })
		let calls = 0
		const thrown = Object.assign(new Error("at the call"), { code: -32601 })
		expect(() =>
			waits.track("ethereum", () => {
				calls++
				throw thrown
			}),
		).toThrow(thrown)
		const plain = { txHash: "0x01" }
		expect(waits.track("aztec", () => plain as unknown as Promise<unknown>)).toBe(plain)
		expect([calls, waits.oldest()]).toEqual([1, null])
	})

	test("a listener that throws changes no answer: a send's hash still reaches the caller", async () => {
		const waits = walletWaits({ now: () => 0 })
		waits.subscribe(() => {
			throw new Error("a broken listener")
		})
		expect(await waits.track("ethereum", async () => "0xab")).toBe("0xab")
		expect(waits.oldest()).toBeNull()
	})
})
