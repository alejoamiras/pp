import { createPublicClient, custom, type Hex } from "viem"
import { describe, expect, it } from "vitest"
import { type Discovering, discoverer, recordingHeads, servedHeads } from "../../src/discovery.ts"

const tick = () => new Promise((r) => setTimeout(r, 0))

describe("discovery", () => {
	it("keeps the latest 1024 heads the endpoint served, read as viem reads them, a head served again among the newest, and no other answer", async () => {
		const head = 0x200n
		const inner = custom({ request: async ({ method }) => (method === "eth_blockNumber" ? `0x${head.toString(16)}` : "0x7") })
		const heads = servedHeads()
		const client = createPublicClient({ transport: recordingHeads(inner, heads), cacheTime: 0, ccipRead: false })
		expect(heads.has(head)).toBe(false)
		expect(await client.getBlockNumber()).toBe(head)
		expect(heads.has(head)).toBe(true)
		expect(await client.getChainId()).toBe(7)
		expect(heads.has(7n)).toBe(false)

		for (let n = 1n; n <= 1023n; n++) heads.add(0x1000n + n)
		await client.getBlockNumber()
		heads.add(0x2000n)
		expect(heads.has(head)).toBe(true)
		expect(heads.has(0x1001n)).toBe(false)
		expect(heads.has(0x1002n)).toBe(true)

		// An endpoint that answers in decimal hands the SDK that number as its head, so it is recorded the same.
		const decimal = custom({ request: async () => "777" })
		expect(
			await createPublicClient({ transport: recordingHeads(decimal, heads), cacheTime: 0, ccipRead: false }).getBlockNumber(),
		).toBe(777n)
		expect(heads.has(777n)).toBe(true)
		const unreadable = custom({ request: async () => "0x" })
		await expect(
			createPublicClient({ transport: recordingHeads(unreadable, heads), cacheTime: 0, ccipRead: false }).getBlockNumber(),
		).rejects.toThrow()
	})

	it("runs one pass at a time, and puts back the cursor of a pass that ends off a served head or fails", async () => {
		const heads = servedHeads()
		heads.add(0x30n)
		let cursor: Hex = "0x10"
		// Where each pass leaves the cursor, and whether it then fails.
		const plan: { cursor: Hex; fail?: true }[] = [{ cursor: "0x20" }, { cursor: "0x20", fail: true }, { cursor: "0x30" }]
		const started: (() => void)[] = []
		const sdk: Discovering = {
			noteManager: {
				getSyncCursor: () => cursor,
				setSyncCursor: (n) => {
					cursor = n
				},
			},
			session: {
				discoverNotes: () =>
					new Promise<void>((resolve, reject) => {
						const p = plan[started.length] as (typeof plan)[number]
						cursor = p.cursor
						started.push(() => (p.fail ? reject(new Error("pass failed")) : resolve()))
					}),
			},
		}
		const sync = discoverer(sdk, heads)

		const first = sync()
		const second = sync()
		// Handled from the start: it rejects as soon as its pass fails, before the assertion below awaits it.
		second.catch(() => {})
		await tick()
		expect(started).toHaveLength(1)
		started[0]?.()
		await first
		expect(cursor).toBe("0x10")

		await tick()
		expect(started).toHaveLength(2)
		started[1]?.()
		await expect(second).rejects.toThrow("pass failed")
		expect(cursor).toBe("0x10")

		const third = sync()
		await tick()
		started[2]?.()
		await third
		expect(cursor).toBe("0x30")
	})
})
