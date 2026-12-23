import { getEventListeners } from "node:events"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { changeCommitment, deriveClaimSalt } from "@pp/bridge-spec"
import { toHex } from "viem"
import { describe, expect, it, vi } from "vitest"
import {
	ASSET,
	CLAIM_KEY,
	DEPLOYMENT,
	expectSeedFor,
	fakePool,
	HUB,
	NULLIFIER,
	openSession,
	PORTAL,
	SPENT_COMMITMENT,
} from "../test/client-fakes"
import { abortable, claimCall, claimInputOf, claimPayload, waitClaimable } from "./claim"
import { sponsoredFpcAddress } from "./payload"
import type { BridgeReceipt } from "./types"

const OPENING = { commitment: 9n, precommitment: 8n, label: 5n, value: 30n }
const TOKEN = toHex(0x70cn, { size: 32 })
const receipt = (o: Partial<BridgeReceipt> = {}): BridgeReceipt => ({
	l1TxHash: toHex(1n, { size: 32 }),
	portal: PORTAL,
	messageKey: toHex(0x4e55n, { size: 32 }),
	leafIndex: 17n,
	nullifier: NULLIFIER,
	changeCommitment: changeCommitment(OPENING.precommitment, OPENING.label),
	amount: 70n,
	asset: ASSET,
	...o,
})

async function setup() {
	const pool = {
		...fakePool(),
		notes: vi.fn(async () => [
			{ commitment: 1n, label: 5n, value: 1n, asset: ASSET, status: "approved" as const },
			{ commitment: SPENT_COMMITMENT, label: 5n, value: 100n, asset: ASSET, status: "spent" as const },
		]),
		nullifierOf: vi.fn(async (c: bigint) => (c === SPENT_COMMITMENT ? NULLIFIER : 1n)),
		changeOpening: vi.fn(async () => OPENING),
	}
	const deployment = { id: DEPLOYMENT.id, hub: HUB, token: TOKEN }
	return { pool, s: await openSession(pool), deployment }
}

describe("claimPayload", () => {
	it("calls the hub's claim_from_pool with the session-derived salt and the pool's opening, paid by the SponsoredFPC; claimCall alone", async () => {
		const t = await setup()
		const p = await claimPayload(t.deployment, t.s, receipt())
		expect(p.feePayer?.equals(await sponsoredFpcAddress())).toBe(true)
		const call = p.calls.find((c) => c.name === "claim_from_pool")!
		expect(call.to.equals(AztecAddress.fromStringUnsafe(HUB))).toBe(true)
		const salt = deriveClaimSalt(CLAIM_KEY, SPENT_COMMITMENT)
		expect(call.args.map((a) => a.toBigInt())).toEqual([BigInt(TOKEN), 70n, NULLIFIER, 8n, 5n, salt, 17n])
		const unpaid = await claimCall(t.deployment, t.s, receipt())
		expect(unpaid.feePayer).toBeUndefined()
		expect(unpaid.calls).toEqual([call])
		expectSeedFor(p, TOKEN)
		expectSeedFor(unpaid, TOKEN)
	})

	it("asks the pool for the change in the receipt's own transaction, never for a scan", async () => {
		const t = await setup()
		const r = receipt({ l1TxHash: toHex(0x5e7dn, { size: 32 }) })
		await claimPayload(t.deployment, t.s, r)
		await claimInputOf(t.deployment, t.s, r)
		expect(t.pool.changeOpening.mock.calls).toEqual([
			[NULLIFIER, r.l1TxHash],
			[NULLIFIER, r.l1TxHash],
		])
	})

	it("refuses a nullifier no owned note has, and an opening that does not commit to the receipt's change", async () => {
		const t = await setup()
		const code = (r: BridgeReceipt) => claimPayload(t.deployment, t.s, r).catch((e: { code: string }) => e.code)
		expect(await code(receipt({ nullifier: 999n }))).toBe("NOTE_NOT_FOUND")
		expect(await code(receipt({ changeCommitment: 1n }))).toBe("OPENING_MISMATCH")
	})
})

describe("waitClaimable", () => {
	it("resolves once the tree passes the message's leaf, and stops when aborted", async () => {
		let size = 0n
		const node = {
			getL1ToL2MessageIndex: vi.fn(async () => 40n),
			getBlockData: vi.fn(async () => ({ header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: size } } } })),
		}
		const forceBlock = vi.fn(async () => {
			size += 32n
		})
		await waitClaimable(node, receipt(), { forceBlock })
		expect(size).toBeGreaterThan(40n)

		const stuck = { ...node, getL1ToL2MessageIndex: vi.fn(async () => undefined) }
		const abort = new AbortController()
		const waiting = waitClaimable(stuck, receipt(), { signal: abort.signal })
		abort.abort()
		await expect(waiting).rejects.toMatchObject({ code: "RPC_FAILED" })
	}, 20_000)

	it("polls a message not yet indexed every POLL_MS (1.5 s) without forceBlock, through a live signal, until it is ready", async () => {
		vi.useFakeTimers()
		try {
			const reads: number[] = []
			const node = {
				getL1ToL2MessageIndex: vi.fn(async () => {
					reads.push(Date.now())
					return reads.length < 2 ? undefined : 40n
				}),
				getBlockData: vi.fn(async () => ({ header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: 64n } } } })),
			}
			const live = new AbortController()
			let ready = false
			const waiting = waitClaimable(node, receipt(), { signal: live.signal }).then(() => {
				ready = true
			})
			await vi.advanceTimersByTimeAsync(1_499)
			expect([reads.length, ready]).toEqual([1, false])
			await vi.advanceTimersByTimeAsync(1)
			await waiting
			expect(reads).toHaveLength(2)
			expect(reads[1]! - reads[0]!).toBe(1_500)
			expect(getEventListeners(live.signal, "abort")).toHaveLength(0)
		} finally {
			vi.useRealTimers()
		}
	})

	it("leaves no timer and no listener on the caller's signal after an abort in the poll delay or during a stalled read", async () => {
		vi.useFakeTimers()
		try {
			const node = { getL1ToL2MessageIndex: vi.fn(async () => undefined), getBlockData: vi.fn(async () => undefined) }
			const abort = new AbortController()
			const outcome = waitClaimable(node, receipt(), { signal: abort.signal }).catch((e: { code?: string }) => e.code)
			await vi.advanceTimersByTimeAsync(100)
			expect(node.getL1ToL2MessageIndex).toHaveBeenCalledOnce()
			abort.abort()
			expect(await outcome).toBe("RPC_FAILED")
			expect([vi.getTimerCount(), getEventListeners(abort.signal, "abort").length]).toEqual([0, 0])
		} finally {
			vi.useRealTimers()
		}
		const stalled = new AbortController()
		const read = abortable(new Promise(() => {}), stalled.signal)
		stalled.abort(new Error("gone"))
		await expect(read).rejects.toThrow("gone")
		expect(getEventListeners(stalled.signal, "abort")).toHaveLength(0)
	})

	it("rejects an abort that lands inside the poll delay at once, and a signal aborted before the first read without reading", async () => {
		const node = {
			getL1ToL2MessageIndex: vi.fn(async () => undefined),
			getBlockData: vi.fn(async () => undefined),
		}
		const abort = new AbortController()
		const outcome = waitClaimable(node, receipt(), { signal: abort.signal }).then(
			() => "resolved",
			(e: { code?: string }) => e.code,
		)
		await vi.waitFor(() => expect(node.getL1ToL2MessageIndex).toHaveBeenCalledOnce())
		await new Promise((r) => setTimeout(r, 200))
		abort.abort()
		const late = new Promise((r) => setTimeout(() => r("still waiting"), 600))
		expect(await Promise.race([outcome, late])).toBe("RPC_FAILED")

		const unread = { getL1ToL2MessageIndex: vi.fn(async () => 40n), getBlockData: vi.fn(async () => undefined) }
		await expect(waitClaimable(unread, receipt(), { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "RPC_FAILED" })
		expect(unread.getL1ToL2MessageIndex).not.toHaveBeenCalled()
		await expect(abortable(new Promise(() => {}), AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone")
	})

	it("rejects at once when aborted during a readiness read, even one that later answers ready", async () => {
		let answer: (index: bigint) => void = () => {}
		const node = {
			getL1ToL2MessageIndex: vi.fn(() => new Promise<bigint>((r) => (answer = r))),
			getBlockData: vi.fn(async () => ({ header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: 64n } } } })),
		}
		const abort = new AbortController()
		const waiting = waitClaimable(node, receipt(), { signal: abort.signal })
		// Handled from the start: it rejects at the abort, before the assertion below awaits it.
		waiting.catch(() => {})
		await vi.waitFor(() => expect(node.getL1ToL2MessageIndex).toHaveBeenCalled())
		abort.abort()
		answer(40n)
		await expect(waiting).rejects.toMatchObject({ code: "RPC_FAILED" })
	})

	it("does not wait out the poll delay when the abort lands just before it", async () => {
		const node = {
			getL1ToL2MessageIndex: vi.fn(async () => undefined),
			getBlockData: vi.fn(async () => undefined),
		}
		const abort = new AbortController()
		// Fires after the wrapped forceBlock settled and before the loop enters its delay.
		const forceBlock = () => {
			const done = Promise.resolve()
			queueMicrotask(() => void done.then(() => abort.abort()))
			return done
		}
		const outcome = waitClaimable(node, receipt(), { forceBlock, signal: abort.signal }).then(
			() => "resolved",
			(e: { code?: string }) => e.code,
		)
		const late = new Promise((r) => setTimeout(() => r("still waiting"), 300))
		expect(await Promise.race([outcome, late])).toBe("RPC_FAILED")
	})

	it("observes a forceBlock that aborts and then rejects, leaving no unhandled rejection", async () => {
		const node = {
			getL1ToL2MessageIndex: vi.fn(async () => undefined),
			getBlockData: vi.fn(async () => undefined),
		}
		const abort = new AbortController()
		const forceBlock = () => {
			abort.abort()
			return Promise.reject(new Error("mine failed"))
		}
		const unhandled = vi.fn()
		process.on("unhandledRejection", unhandled)
		try {
			await expect(waitClaimable(node, receipt(), { forceBlock, signal: abort.signal })).rejects.toMatchObject({ code: "RPC_FAILED" })
			await new Promise((r) => setTimeout(r, 0))
			expect(unhandled).not.toHaveBeenCalled()
		} finally {
			process.off("unhandledRejection", unhandled)
		}
	})
})
