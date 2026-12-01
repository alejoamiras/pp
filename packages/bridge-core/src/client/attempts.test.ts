import { BaseError, type Hash, TransactionNotFoundError, TransactionReceiptNotFoundError } from "viem"
import { describe, expect, it } from "vitest"
import { latestMined, type Observed, observe, pendingStep, planAttempt } from "./attempts"
import type { JournalRecord } from "./journal"

const H1 = `0x${"01".repeat(32)}` as Hash
const H2 = `0x${"02".repeat(32)}` as Hash
const record = (attempts: JournalRecord["attempts"], evicted?: true): JournalRecord => ({
	nullifier: 7n,
	recipient: "0xab",
	amount: 1n,
	attempts,
	...(evicted ? { evicted } : {}),
})

type Reads = { receipt?: () => unknown; tx?: () => unknown }
function reader(r: Reads) {
	const calls: string[] = []
	const answer = async (name: string, f?: () => unknown) => {
		calls.push(name)
		if (!f) throw new Error(`unexpected ${name}`)
		return f()
	}
	return {
		calls,
		c: {
			getTransactionReceipt: () => answer("receipt", r.receipt),
			getTransaction: () => answer("tx", r.tx),
		} as never,
	}
}
const notFound = () => {
	throw new TransactionReceiptNotFoundError({ hash: H1 })
}

describe("observe", () => {
	it("reads nothing for a hashless attempt", async () => {
		const { c, calls } = reader({})
		expect(await observe(c, {})).toEqual({ state: "hashless" })
		expect(calls).toEqual([])
	})

	it("tells a mined, a reverted, a pending and an unknown attempt apart", async () => {
		expect(await observe(reader({ receipt: () => ({ status: "success", blockNumber: 9n }) }).c, { l1TxHash: H1 })).toEqual({
			state: "pending",
			mined: { hash: H1, block: 9n },
		})
		expect(await observe(reader({ receipt: () => ({ status: "reverted", blockNumber: 9n }) }).c, { l1TxHash: H1 })).toEqual({
			state: "reverted",
		})
		expect(await observe(reader({ receipt: notFound, tx: () => ({ hash: H1 }) }).c, { l1TxHash: H1 })).toEqual({ state: "pending" })
		const gone = () => {
			throw new TransactionNotFoundError({ hash: H1 })
		}
		expect(await observe(reader({ receipt: notFound, tx: gone }).c, { l1TxHash: H1 })).toEqual({ state: "unknown" })
	})

	it("passes on any read failure but a not-found one", async () => {
		const down = new BaseError("rpc down")
		const plain = new Error("plain")
		for (const e of [down, plain]) {
			const fail = () => {
				throw e
			}
			await expect(observe(reader({ receipt: fail }).c, { l1TxHash: H1 })).rejects.toBe(e)
			await expect(observe(reader({ receipt: notFound, tx: fail }).c, { l1TxHash: H1 })).rejects.toBe(e)
		}
	})
})

describe("latestMined", () => {
	const mined = (hash: Hash, block: bigint): Observed => ({ state: "pending", mined: { hash, block } })
	const unmined: Observed = { state: "unknown" }

	it("is the successful attempt in the highest block, the later one on a tie", () => {
		expect(latestMined([])).toBeUndefined()
		expect(latestMined([unmined])).toBeUndefined()
		expect(latestMined([mined(H1, 5n), unmined])).toEqual({ hash: H1, block: 5n })
		expect(latestMined([unmined, mined(H1, 5n)])).toEqual({ hash: H1, block: 5n })
		expect(latestMined([mined(H1, 9n), mined(H2, 5n)])).toEqual({ hash: H1, block: 9n })
		expect(latestMined([mined(H1, 5n), mined(H2, 9n)])).toEqual({ hash: H2, block: 9n })
		expect(latestMined([mined(H1, 5n), mined(H2, 5n)])).toEqual({ hash: H2, block: 5n })
	})
})

describe("pendingStep", () => {
	it("is prepared before any attempt, and submitted while any attempt is not a confirmed revert", () => {
		expect(pendingStep(record([]), [])).toBe("prepared")
		expect(pendingStep(record([{ l1TxHash: H1 }, { l1TxHash: H2 }]), ["reverted", "unknown"])).toBe("submitted")
	})
})

describe("planAttempt", () => {
	it("refuses states that do not match the record's attempts one to one", () => {
		expect(() =>
			planAttempt(record([{ l1TxHash: H1 }, {}]), ["pending"], { nullifier: 7n, recipient: "0xab", amount: 1n }, false),
		).toThrow("one state per attempt")
	})
})
