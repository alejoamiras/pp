import type { Hash, Hex } from "viem"
import { describe, expect, it, vi } from "vitest"
import { BridgeClientError } from "./errors"
import { allPages, type ExitPin, type ExitReads, exitState, exitStatus, messageIndices, settleWith } from "./exits"
import type { ExitTicket } from "./types"

const T: ExitTicket = {
	kind: "ragequit",
	token: `0x${"01".repeat(32)}`,
	payee: "0x00000000000000000000000000000000000000e5",
	amount: 10n,
	label: 3n,
	l2TxHash: `0x${"02".repeat(32)}`,
	messageIndexInTx: 0,
}
const W = { epoch: 4n, leafId: 9n }
const TX = `0x${"aa".repeat(32)}` as Hash
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex

/**
 * Headers at heights 10, 11, …; the n-th pin sees `settled[n]` and `witness[n]` (each list's last entry
 * thereafter) and, unless `paid` says otherwise, the exit id paid exactly when it sees an event.
 * `moved` makes a header no longer canonical once a read has used it.
 */
const reads = (o: Partial<{ witness: boolean | boolean[]; settled: (Hash | null)[]; paid: boolean; moved: boolean }>) => {
	const settled = o.settled ?? [null]
	const witnesses = Array.isArray(o.witness) ? o.witness : [o.witness !== false]
	let height = 10n
	const pinned: { floor: bigint | undefined; at: ExitPin }[] = []
	const used: ExitPin[] = []
	const use = (at: ExitPin) => used.push(at)
	const nth = <T>(xs: readonly T[], at: ExitPin): T | undefined =>
		xs[
			Math.min(
				pinned.findIndex((p) => p.at === at),
				xs.length - 1,
			)
		]
	const eventAt = (at: ExitPin) => nth(settled, at) ?? null
	const io: ExitReads = {
		pin: vi.fn(async (floor?: bigint) => {
			const at = { number: height++, hash: h(Number(height)) }
			pinned.push({ floor, at })
			return at
		}),
		holds: vi.fn(async () => {
			if (o.moved) throw new BridgeClientError("RPC_INCONSISTENT")
		}),
		witness: async (_, at) => (use(at), nth(witnesses, at) ? W : undefined),
		settledTx: async (_, at) => (use(at), eventAt(at)),
		paid: async (_, at) => (use(at), o.paid ?? eventAt(at) !== null),
	}
	return Object.assign(io, { pinned, used })
}

describe("exit tickets", () => {
	it("reads pages of a cursor-paged query past a short one and one it keeps nothing of, until one comes back empty", async () => {
		const pages: Record<string, { items: number[]; next?: string }> = {
			"": { items: [1, 2], next: "a" },
			a: { items: [3], next: "b" },
			b: { items: [4], next: "c" },
			c: { items: [] },
		}
		const fetch = vi.fn(async (after: string | undefined) => pages[after ?? ""] as { items: number[]; next?: string })
		expect(await allPages(fetch)).toEqual([1, 2, 3, 4])
		expect(fetch.mock.calls.map((c) => c[0])).toEqual([undefined, "a", "b", "c"])
		expect(await allPages(fetch, (n) => n !== 3)).toEqual([1, 2, 4])
		await expect(allPages(async () => ({ items: [1] }))).rejects.toThrow("gave no cursor")
	})

	it("weighs each page's items while that page is the last one read, and keeps only those `keep` passes", async () => {
		const asked: number[] = []
		const weighed: [number, number][] = []
		const fetch = async (after: number | undefined) => {
			const n = after ?? 0
			asked.push(n)
			return n < 3 ? { items: [n * 10, n * 10 + 1], next: n + 1 } : { items: [] }
		}
		const keep = (x: number) => {
			weighed.push([x, asked.length])
			return x % 2 === 0
		}
		expect(await allPages(fetch, keep)).toEqual([0, 10, 20])
		expect(weighed).toEqual([
			[0, 1],
			[1, 1],
			[10, 2],
			[11, 2],
			[20, 3],
			[21, 3],
		])
	})

	it("gives identical tickets in one transaction successive occurrences", () => {
		expect(messageIndices([h(5), h(5)], [h(7), h(5), h(5)])).toEqual([1, 2])
		expect(messageIndices([h(5), h(5), h(6)], [h(5)])).toEqual([0, undefined, undefined])
	})
})

describe("exitState", () => {
	it("E1u is proving at the controlled pre-root read, ready once a witness exists, settled once its exit id is paid", async () => {
		expect(await exitState(reads({ witness: false }), T)).toEqual({ status: "proving" })
		expect(await exitState(reads({}), T)).toEqual({ status: "ready", witness: W })
		expect(await exitState(reads({ settled: [TX] }), T)).toEqual({ status: "settled", tx: TX })
		// An identical exit's leaf may pay this id before an Outbox root covers this ticket's own leaf.
		expect(await exitState(reads({ settled: [TX], witness: false }), T)).toEqual({ status: "settled", tx: TX })
	})

	it("reads an exit id the pinned header has not paid as ready without looking for its event, whatever another branch holds", async () => {
		const io = reads({ settled: [TX], paid: false })
		const scan = vi.spyOn(io, "settledTx")
		expect(await exitState(io, T)).toEqual({ status: "ready", witness: W })
		expect(await exitStatus(io, T)).toBe("ready")
		expect(scan).not.toHaveBeenCalled()
	})

	it("reads status from the paid flag alone, never scanning for the settling transaction", async () => {
		const io = reads({ settled: [TX], witness: false })
		const scan = vi.spyOn(io, "settledTx")
		expect(await exitStatus(reads({ witness: false }), T)).toBe("proving")
		expect(await exitStatus(reads({}), T)).toBe("ready")
		expect(await exitStatus(io, T)).toBe("settled")
		expect(scan).not.toHaveBeenCalled()
		await expect(exitStatus(reads({ moved: true }), T)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})

	it("re-reads once, at a header no lower than the first, when the exit id is paid but its event is missing, then reports the inconsistency", async () => {
		const io = reads({ paid: true, settled: [null, TX] })
		expect(await exitState(io, T)).toEqual({ status: "settled", tx: TX })
		const [first, second] = io.pinned
		expect(second?.floor).toBe(first?.at.number)
		await expect(exitState(reads({ paid: true }), T)).rejects.toThrow(/RPC_INCONSISTENT/)
	})

	it("reads one decision at one header, and refuses it when that header moved during the reads", async () => {
		const io = reads({ settled: [TX] })
		await exitState(io, T)
		expect(io.used).toEqual([io.pinned[0]?.at, io.pinned[0]?.at])
		expect(io.holds).toHaveBeenCalledWith(io.pinned[0]?.at)
		for (const o of [{ witness: false }, {}, { settled: [TX] }])
			await expect(exitState(reads({ ...o, moved: true }), T)).rejects.toMatchObject({ code: "RPC_INCONSISTENT" })
	})
})

describe("settleWith", () => {
	it("refuses a proving ticket and returns an existing settlement without sending", async () => {
		const send = vi.fn(async () => TX)
		await expect(settleWith(reads({ witness: false }), T, send)).rejects.toThrow(/EXIT_NOT_READY/)
		const done = reads({ settled: [TX] })
		expect(await settleWith(done, T, send)).toBe(TX)
		expect(send).not.toHaveBeenCalled()
		expect(done.pin).toHaveBeenCalledOnce()
	})

	it("returns the other payer's transaction when a race reverts its own send", async () => {
		const other = `0x${"bb".repeat(32)}` as Hash
		const raced = reads({ settled: [null, other] })
		expect(
			await settleWith(raced, T, async () => {
				throw new Error("reverted")
			}),
		).toBe(other)
		await expect(
			settleWith(reads({}), T, async () => {
				throw new Error("reverted")
			}),
		).rejects.toThrow("reverted")
		// Only this client's own error proves a broadcast; any other error is re-read for a race.
		for (const failure of [
			new BridgeClientError("UNCERTAIN", { source: "TimeoutError" }),
			Object.assign(new Error("relay failed"), { l1TxHash: TX }),
		])
			expect(
				await settleWith(reads({ settled: [null, other] }), T, async () => {
					throw failure
				}),
			).toBe(other)
	})

	it("finds a race's settlement by the exit id alone, with no witness at the re-read's header", async () => {
		const raced = reads({ settled: [null, TX], witness: [true, false] })
		expect(
			await settleWith(raced, T, async () => {
				throw new Error("reverted")
			}),
		).toBe(TX)
		expect(raced.pinned).toHaveLength(2)
	})

	it("leaves a broadcast send's error to that send's own floored re-read", async () => {
		const io = reads({ settled: [null, TX] })
		const uncertain = new BridgeClientError("UNCERTAIN", { l1TxHash: TX })
		await expect(
			settleWith(io, T, async () => {
				throw uncertain
			}),
		).rejects.toBe(uncertain)
		expect(io.pin).toHaveBeenCalledOnce()
	})
})
