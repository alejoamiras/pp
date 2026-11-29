import { describe, expect, test, vi } from "vitest"
import { awaitL1Receipt } from "./l1-receipt"

const HASH = "0xabc" as `0x${string}`
const RECEIPT = { status: "success" }
const noWait = () => Promise.resolve()

describe("awaitL1Receipt", () => {
	test("returns the receipt when the wait succeeds first try", async () => {
		const r = await awaitL1Receipt(
			{
				waitForTransactionReceipt: async () => RECEIPT,
				getTransactionReceipt: async () => {
					throw new Error("must not be called")
				},
			},
			HASH,
			{ waitMs: noWait },
		)
		expect(r).toBe(RECEIPT)
	})

	test("recovers a mined-despite-timeout receipt via the direct read (the stranding bug)", async () => {
		let waits = 0
		const r = await awaitL1Receipt(
			{
				waitForTransactionReceipt: async () => {
					waits++
					throw new Error("Timed out while waiting for transaction")
				},
				getTransactionReceipt: async () => RECEIPT,
			},
			HASH,
			{ waitMs: noWait },
		)
		expect(r).toBe(RECEIPT)
		expect(waits).toBe(1)
	})

	test("a REVERTED receipt throws immediately - a mined revert must never read as success", async () => {
		// The fuel flow marks APPROVE done and deposit legs parse events off any returned receipt, so a
		// reverted tx returning normally silently corrupts the run.
		await expect(
			awaitL1Receipt(
				{
					waitForTransactionReceipt: async () => ({ status: "reverted" }),
					getTransactionReceipt: async () => ({ status: "reverted" }),
				},
				HASH,
				{ waitMs: noWait },
			),
		).rejects.toThrow(/reverted on-chain/)
	})

	test("a reverted receipt recovered via the direct read ALSO throws (not returned as mined)", async () => {
		await expect(
			awaitL1Receipt(
				{
					waitForTransactionReceipt: async () => {
						throw new Error("Timed out while waiting for transaction")
					},
					getTransactionReceipt: async () => ({ status: "reverted" }),
				},
				HASH,
				{ waitMs: noWait },
			),
		).rejects.toThrow(/reverted on-chain/)
	})

	test("keeps retrying while unmined, narrates each round, then returns once mined", async () => {
		const seen: number[] = []
		let round = 0
		const r = await awaitL1Receipt(
			{
				waitForTransactionReceipt: async () => {
					round++
					if (round < 3) throw new Error("timeout")
					return RECEIPT
				},
				getTransactionReceipt: async () => {
					throw new Error("not found")
				},
			},
			HASH,
			{ waitMs: noWait, onStillWaiting: (a) => seen.push(a) },
		)
		expect(r).toBe(RECEIPT)
		expect(seen).toEqual([1, 2])
	})

	test("exhausted attempts throw the resumable-Pending message (never a bare viem timeout)", async () => {
		await expect(
			awaitL1Receipt(
				{
					waitForTransactionReceipt: async () => {
						throw new Error("timeout")
					},
					getTransactionReceipt: async () => {
						throw new Error("not found")
					},
				},
				HASH,
				{ attempts: 2, waitMs: noWait },
			),
		).rejects.toThrow(/stays in Pending.*Retry resumes/s)
	})

	test("waits the given rounds, each with its timeout and a 2 s pause, and keeps the last failure as the cause", async () => {
		const timeouts: (number | undefined)[] = []
		const pauses: number[] = []
		const last = new Error("timeout 2")
		let round = 0
		const e = await awaitL1Receipt(
			{
				waitForTransactionReceipt: async ({ timeout }: { timeout?: number }) => {
					timeouts.push(timeout)
					throw ++round === 2 ? last : new Error("timeout 1")
				},
				getTransactionReceipt: async () => {
					throw new Error("not found")
				},
			},
			HASH,
			{ attempts: 2, attemptTimeoutMs: 5, waitMs: async (ms) => void pauses.push(ms) },
		).catch((x: unknown) => x)
		expect([timeouts, pauses]).toEqual([
			[5, 5],
			[2_000, 2_000],
		])
		expect((e as Error).cause).toBe(last)
	})

	test("waits 90 s per round and pauses on a real timer by default", async () => {
		vi.useFakeTimers()
		try {
			const timeouts: (number | undefined)[] = []
			let round = 0
			const receipt = awaitL1Receipt(
				{
					waitForTransactionReceipt: async ({ timeout }: { timeout?: number }) => {
						timeouts.push(timeout)
						if (round++ === 0) throw new Error("timeout")
						return RECEIPT
					},
					getTransactionReceipt: async () => {
						throw new Error("not found")
					},
				},
				HASH,
			)
			await vi.advanceTimersByTimeAsync(2_000)
			expect(await receipt).toBe(RECEIPT)
			expect(timeouts).toEqual([90_000, 90_000])
		} finally {
			vi.useRealTimers()
		}
	})

	test("throws a reverted receipt from the wait at once, even when the direct read finds nothing", async () => {
		let waits = 0
		const reverted = awaitL1Receipt(
			{
				waitForTransactionReceipt: async () => {
					waits++
					return { status: "reverted" }
				},
				getTransactionReceipt: async () => {
					throw new Error("not found")
				},
			},
			HASH,
			{ waitMs: noWait },
		)
		await expect(reverted).rejects.toThrow(/reverted on-chain/)
		expect(waits).toBe(1)
	})

	test("retries a rejection that only looks like a revert because it is not an Error", async () => {
		let waits = 0
		const lookalike = { message: "transaction 0xabc reverted on-chain" }
		const e = await awaitL1Receipt(
			{
				waitForTransactionReceipt: async () => {
					waits++
					throw lookalike
				},
				getTransactionReceipt: async () => {
					throw new Error("not found")
				},
			},
			HASH,
			{ attempts: 2, waitMs: noWait },
		).catch((x: unknown) => x)
		expect([waits, (e as Error).cause]).toEqual([2, lookalike])
	})
})
