// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { type ReactNode, useLayoutEffect, useState } from "react"
import type { Hex } from "viem"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { BridgeFailure, NothingSent, type UiCode } from "../data/errors"
import { createFixtureSource } from "../data/fixtures"
import { ACCOUNTS } from "../data/fixtures/seed"
import type { Stage } from "../data/pending"
import type { AztecReceipt, ReceiptPort, RevertView, Sent, Timer } from "../data/ports"
import { createSendLock } from "../data/send-lock"
import type { AztecAddress } from "../data/stack-types"
import { UNCONFIRMED } from "../data/tx"
import { guarded } from "../features/actions/shared"
import { READ_WAIT_MS, type SendHooks, type Tx, useTx } from "./useTx"

afterEach(cleanup)

const FROM = ACCOUNTS.aztec
const OTHER = `0x${"2d".repeat(32)}` as AztecAddress
const TX_HASH: Hex = `0x${"ab".repeat(32)}`
const OPTS = { amount: 5n, changes: [] }

/**
 * `reading` is the account's balance read a refresh starts after a send; it lands when that promise settles.
 * `tips` answers the node's proven and finalized blocks, counting each read in `reads`. `host` renders around the hook; `record` sees each render's value.
 */
function tx(
	o: {
		receipts?: ReceiptPort
		reading?: Promise<bigint>
		tips?: { proven(): number; finalized(): number }
		timer?: Timer
		host?: (hook: ReactNode) => ReactNode
		record?: (t: Tx) => void
	} = {},
) {
	const { source, control } = createFixtureSource(null)
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const { host = (hook: ReactNode) => hook } = o
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{host(children)}</QueryClientProvider>
	const { reading } = o
	const refresh = () =>
		void (reading && client.fetchQuery({ queryKey: ["aztec", FROM, "balances"], queryFn: () => reading }).catch(() => {}))
	const { tips } = o
	const reads = { count: 0 }
	const tip = (read: () => number) => async () => {
		reads.count++
		return read()
	}
	const timed = o.timer ? { ...source, timer: o.timer } : source
	const withReceipts = o.receipts ? { ...timed, receipts: o.receipts } : timed
	// The proven tip is no clock method: a page that reads it, as one did, lifts a hold the PXE still keeps.
	const clock = tips && { ...source.clock, aztecProven: tip(tips.proven), aztecFinalized: tip(tips.finalized) }
	const s = clock ? { ...withReceipts, clock } : withReceipts
	const lock = createSendLock()
	const hook = renderHook(
		() => {
			const t = useTx(s, refresh, lock)
			o.record?.(t)
			return t
		},
		{ wrapper },
	)
	return { result: hook.result, unmount: hook.unmount, control, client, reads, lock }
}

const BALANCES = ["aztec", FROM, "balances"]

const landing = async (on: SendHooks): Promise<Sent> => {
	on.handedOff()
	on.sent()
	return { status: "success", txHash: TX_HASH }
}

/** A send handed to the wallet whose wait for its block ended unanswered. */
const unanswered =
	(txHash = TX_HASH) =>
	async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		return { status: "unconfirmed", txHash }
	}

/** Receipts that answer `aztec`, and revert views by `view`; with none, a view read fails, as at an unreachable node. */
const receiptsOf = (aztec: ReceiptPort["aztec"], view?: ReceiptPort["aztecRevertView"]): ReceiptPort => ({
	aztec,
	aztecRevertView: view ?? (() => Promise.reject(new Error("the node's socket closed"))),
	requestStatus: async () => ({ status: "waiting" as const }),
	forgetRequestStatuses: () => {},
})

const included = (): ReceiptPort => receiptsOf(vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "success" }))

test.each([
	{ when: "before the handoff", handed: false, error: new Error("the node's socket closed"), code: "NOT_SENT", held: null },
	{ when: "before the handoff", handed: false, error: new BridgeFailure("PAGE_LOAD_FAILED"), code: "NOT_SENT", held: null },
	{ when: "past the handoff", handed: true, error: new Error("the node's socket closed"), code: "UNKNOWN", held: "TX_UNSETTLED_NO_HASH" },
])("$error.message thrown $when reads $code and holds the account: $held", async ({ handed, error, code, held }) => {
	const { result } = tx()
	const failing = (on: SendHooks): Promise<Sent> => {
		if (handed) on.handedOff()
		return Promise.reject(error)
	}
	let outcome: unknown
	await act(async () => {
		outcome = await result.current.run("unshield", FROM, failing, OPTS)
	})
	expect(outcome).toEqual({ ok: false, code })
	expect(result.current.activity).toBeNull()
	expect(result.current.blocked("unshield", FROM)).toBe(held)
	expect(result.current.claimBlocked(FROM), "a claim into the held account waits too").toBe(held)
	expect(result.current.claimBlocked(OTHER), "a hold is its own account's").toBeNull()
})

test("a send proved unsent past the handoff holds nothing and names its own failure, and its second try runs under the same lock", async () => {
	const { result, lock } = tx()
	const holders: unknown[] = []
	const retried = async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		// Where the adapter tries again: a claim cannot take the page's send between the two tries.
		holders.push(lock.holder())
		on.handedOff()
		throw new NothingSent(new BridgeFailure("LIST_MOVED"))
	}
	let outcome: unknown
	await act(async () => {
		outcome = await result.current.run("unshield", FROM, retried, OPTS)
	})
	expect(outcome).toEqual({ ok: false, code: "LIST_MOVED" })
	expect(holders).toEqual(["send"])
	await act(async () => {
		outcome = await result.current.run("unshield", FROM, () => Promise.reject(new NothingSent(new BridgeFailure("LABEL_ABSENT"))), OPTS)
	})
	expect(outcome, "before any handoff, it names its failure too").toEqual({ ok: false, code: "LABEL_ABSENT" })
	expect([result.current.blocked("unshield", FROM), result.current.claimBlocked(FROM), lock.holder()]).toEqual([null, null, null])
})

test("while a claim holds the page's send, a token send is refused with CLAIM_BUSY before the wallet is asked", async () => {
	const { result, lock } = tx()
	let release = (): void => {}
	act(() => {
		release = lock.take("claim") ?? release
	})
	expect(result.current.blocked("unshield", FROM)).toBe("CLAIM_BUSY")
	const send = vi.fn(landing)
	let outcome: unknown
	await act(async () => {
		outcome = await result.current.run("unshield", FROM, send, OPTS)
	})
	expect(outcome).toEqual({ ok: false, code: "CLAIM_BUSY" })
	expect(send).not.toHaveBeenCalled()
	act(() => release())
	expect(result.current.blocked("unshield", FROM)).toBeNull()
})

/** A send answered as reverted in block `block`. */
const revertingAt =
	(block: number, txHash = TX_HASH) =>
	async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		on.sent()
		return { status: "reverted", txHash, block }
	}

/** Reads the finalized tip again; the query tells its observers in a later task. */
async function readTip(client: QueryClient) {
	await act(() => client.refetchQueries({ queryKey: ["clock", "aztec"] }))
	await act(() => new Promise((r) => setTimeout(r, 0)))
}

test("a reverted shield holds a shield, a private send and a claim until its block is finalized, not proven, and its receipt still reads it reverted there", async () => {
	let finalized = 39
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "reverted", block: 40, final: true })
	const { result, client, reads } = tx({ receipts: receiptsOf(aztec), tips: { proven: () => 40, finalized: () => finalized } })
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	const held = () => [
		result.current.blocked("shield", FROM),
		result.current.blocked("transferPrivate", FROM),
		result.current.claimBlocked(FROM),
	]
	await waitFor(() => expect(reads.count).toBe(1))
	await act(async () => {})
	expect([held(), aztec.mock.calls]).toEqual([["WAIT_FINALITY", "WAIT_FINALITY", "WAIT_FINALITY"], []])
	finalized = 40
	await act(() => client.refetchQueries({ queryKey: ["clock", "aztec"] }))
	await waitFor(() => expect(held()).toEqual([null, null, null]))
	expect(aztec.mock.calls).toEqual([[TX_HASH]])
})

test("a reverted shield read included once its block is final lands as a held send read included would, and nothing opens on height alone", async () => {
	let finalized = 39
	let land: (v: bigint) => void = () => {}
	// Its block was replaced before it was final, and the same transaction landed in another.
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "success" })
	const tips = { proven: () => 40, finalized: () => finalized }
	const { result, client, lock } = tx({ receipts: receiptsOf(aztec), tips, reading: new Promise((r) => (land = r)) })
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	await waitFor(() => expect(result.current.blocked("shield", OTHER)).toBe("WAIT_FINALITY"))
	finalized = 40
	await act(() => client.refetchQueries({ queryKey: ["clock", "aztec"] }))
	await waitFor(() => expect(result.current.activity).toMatchObject({ action: "shield", from: FROM, stage: "included" }))
	expect([aztec.mock.calls, result.current.blocked("shield", OTHER), lock.holder()]).toEqual([[[TX_HASH]], "TX_BUSY", "send"])
	await act(async () => land(1n))
	await waitFor(() => expect(result.current.activity).toBeNull())
	expect([result.current.blocked("shield", FROM), result.current.claimBlocked(OTHER), lock.holder()]).toEqual([null, null, null])
})

test("a reverted shield read again in a newer block waits for that block; one read pending, a failed read, and a revert the node does not mark final keep the wait", async () => {
	let finalized = 40
	const aztec = vi
		.fn<ReceiptPort["aztec"]>()
		.mockResolvedValueOnce({ status: "reverted", block: 42, final: false })
		.mockResolvedValueOnce({ status: "pending" })
		.mockRejectedValueOnce(new Error("the node's socket closed"))
		.mockResolvedValueOnce({ status: "reverted", block: 42, final: false })
		.mockResolvedValue({ status: "reverted", block: 42, final: true })
	const { result, client } = tx({ receipts: receiptsOf(aztec), tips: { proven: () => 42, finalized: () => finalized } })
	// Reads of the same block in the same millisecond, as a fast node or a coarse clock gives: each one checks.
	vi.useFakeTimers({ toFake: ["Date"] })
	onTestFinished(() => void vi.useRealTimers())
	const poll = async (tip: number) => {
		finalized = tip
		await readTip(client)
	}
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(1))
	await poll(41)
	expect([aztec.mock.calls.length, result.current.blocked("shield", OTHER)]).toEqual([1, "WAIT_FINALITY"])
	await poll(42)
	await poll(42)
	await poll(42)
	expect([aztec.mock.calls.length, result.current.blocked("shield", OTHER)]).toEqual([4, "WAIT_FINALITY"])
	await poll(42)
	await waitFor(() => expect(result.current.blocked("shield", OTHER)).toBeNull())
	expect(aztec.mock.calls.length).toBe(5)
})

test("a landing that fails keeps the wait but records the send landed, unread, and the next read of the finalized tip lands it again, read", async () => {
	let finalized = 40
	let fail = true
	// A timer that breaks its contract and rejects: the one way a landing can fail.
	const timer: Timer = { now: () => 0, sleep: () => (fail ? Promise.reject(new Error("the timer failed")) : new Promise(() => {})) }
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "success" })
	let land: (v: bigint) => void = () => {}
	const tips = { proven: () => 40, finalized: () => finalized }
	const { result, client } = tx({ receipts: receiptsOf(aztec), tips, timer, reading: new Promise((r) => (land = r)) })
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(1))
	await waitFor(() => expect(result.current.activity).toBeNull())
	expect([result.current.blocked("shield", OTHER), result.current.landedLater.get(TX_HASH)]).toEqual(["WAIT_FINALITY", false])
	fail = false
	finalized = 41
	await act(() => client.refetchQueries({ queryKey: ["clock", "aztec"] }))
	await waitFor(() => expect(result.current.activity).toMatchObject({ action: "shield", stage: "included" }))
	await act(async () => land(1n))
	await waitFor(() => expect(result.current.blocked("shield", OTHER)).toBeNull())
	expect([aztec.mock.calls.length, result.current.landedLater.get(TX_HASH)]).toEqual([2, true])
})

test("a reverted send read included while the page's send is taken keeps the wait, and the next read of the tip lands it", async () => {
	let land: (v: bigint) => void = () => {}
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "success" })
	const tips = { proven: () => 40, finalized: () => 40 }
	const { result, client, lock } = tx({ receipts: receiptsOf(aztec), tips, reading: new Promise((r) => (land = r)) })
	let claim: (() => void) | null = null
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
		claim = lock.take("claim")
	})
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(1))
	await act(async () => {})
	act(() => claim?.())
	expect([result.current.activity, result.current.blocked("shield", OTHER), result.current.landedLater.size]).toEqual([
		null,
		"WAIT_FINALITY",
		0,
	])
	await readTip(client)
	await waitFor(() => expect(result.current.activity).toMatchObject({ action: "shield", from: FROM, stage: "included" }))
	await act(async () => land(1n))
	await waitFor(() => expect(result.current.blocked("shield", OTHER)).toBeNull())
	expect(result.current.landedLater.get(TX_HASH)).toBe(true)
})

test("a reverted shield read included joins the sends landed later, with its read, no later than the render that ends the wait", async () => {
	let land: (v: bigint) => void = () => {}
	const renders: [UiCode | null, boolean | undefined][] = []
	const record = (t: Tx) => void renders.push([t.blocked("shield", OTHER), t.landedLater.get(TX_HASH)])
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "success" })
	const tips = { proven: () => 40, finalized: () => 40 }
	const { result } = tx({ receipts: receiptsOf(aztec), tips, reading: new Promise((r) => (land = r)), record })
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	await waitFor(() => expect(result.current.activity).toMatchObject({ action: "shield", stage: "included" }))
	await act(async () => land(1n))
	await waitFor(() => expect(result.current.blocked("shield", OTHER)).toBeNull())
	const since = renders.findIndex(([b]) => b === "WAIT_FINALITY")
	const open = renders.slice(since).filter(([b]) => b === null)
	expect([since >= 0, open.length > 0, open.every(([, read]) => read === true)]).toEqual([true, true, true])
})

test("held sends a Refresh reads included each join the sends landed later, with their reads, no later than the render that frees their account; one read pending does not", async () => {
	let land: (v: bigint) => void = () => {}
	const LATER: Hex = `0x${"ef".repeat(32)}`
	const WAITING: Hex = `0x${"9a".repeat(32)}`
	const THIRD = `0x${"3e".repeat(32)}` as AztecAddress
	const renders: [UiCode | null, boolean | undefined][] = []
	const record = (t: Tx) => void renders.push([t.blocked("unshield", FROM), t.landedLater.get(TX_HASH)])
	const aztec = vi.fn<ReceiptPort["aztec"]>(async (h) => (h === WAITING ? { status: "pending" } : { status: "success" }))
	// Only FROM's balances are read again, so OTHER's landing ends unread.
	const { result } = tx({ receipts: receiptsOf(aztec), reading: new Promise((r) => (land = r)), record })
	await act(async () => {
		await result.current.run("unshield", FROM, unanswered(), OPTS)
		await result.current.run("unshield", OTHER, unanswered(LATER), OPTS)
		await result.current.run("unshield", THIRD, unanswered(WAITING), OPTS)
	})
	const checking = act(() => result.current.check())
	await waitFor(() => expect(result.current.activity).toMatchObject({ action: "unshield", from: FROM, stage: "included" }))
	await act(async () => land(1n))
	await checking
	const landed = result.current.landedLater
	expect([landed.get(TX_HASH), landed.get(LATER), landed.has(WAITING)]).toEqual([true, false, false])
	const since = renders.findIndex(([b]) => b === "TX_UNSETTLED")
	const open = renders.slice(since).filter(([b]) => b === null)
	expect([since >= 0, open.length > 0, open.every(([, read]) => read === true)]).toEqual([true, true, true])
})

test("a receipt read that answers included after the page let go of the hook lands nothing and takes no lock", async () => {
	let answer: (r: AztecReceipt) => void = () => {}
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockImplementationOnce(() => new Promise((r) => (answer = r)))
	const tips = { proven: () => 40, finalized: () => 40 }
	const { result, lock, unmount } = tx({ receipts: receiptsOf(aztec), tips, reading: new Promise(() => {}) })
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(1))
	unmount()
	await act(async () => answer({ status: "success" }))
	expect(lock.holder()).toBeNull()
})

test("a receipt read that answers included in the commit that removes the hook, before its passive effects run, takes no lock", async () => {
	let answer: (r: AztecReceipt) => void = () => {}
	let drop = () => {}
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockImplementationOnce(() => new Promise((r) => (answer = r)))
	function Answers() {
		useLayoutEffect(() => answer({ status: "success" }), [])
		return null
	}
	function Swap({ hook }: { hook: ReactNode }) {
		const [on, setOn] = useState(true)
		drop = () => setOn(false)
		return on ? hook : <Answers />
	}
	const tips = { proven: () => 40, finalized: () => 40 }
	const host = (hook: ReactNode) => <Swap hook={hook} />
	const { result, lock } = tx({ receipts: receiptsOf(aztec), tips, reading: new Promise(() => {}), host })
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(1))
	// Outside act, a removal on the default lane runs its passive cleanups in a later task than its commit.
	const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	const was = env.IS_REACT_ACT_ENVIRONMENT
	env.IS_REACT_ACT_ENVIRONMENT = false
	try {
		drop()
		await new Promise((r) => setTimeout(r, 50))
	} finally {
		env.IS_REACT_ACT_ENVIRONMENT = was
	}
	expect(lock.holder()).toBeNull()
})

test("a read of the tip while a receipt read is still out reads that receipt no second time", async () => {
	let answer: (r: AztecReceipt) => void = () => {}
	const aztec = vi
		.fn<ReceiptPort["aztec"]>()
		.mockImplementationOnce(() => new Promise((r) => (answer = r)))
		.mockResolvedValue({ status: "reverted", block: 40, final: true })
	const { result, client } = tx({ receipts: receiptsOf(aztec), tips: { proven: () => 40, finalized: () => 40 } })
	await act(async () => {
		await result.current.run("shield", FROM, revertingAt(40), OPTS)
	})
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(1))
	await readTip(client)
	await readTip(client)
	expect([aztec.mock.calls.length, result.current.blocked("shield", OTHER)]).toEqual([1, "WAIT_FINALITY"])
	await act(async () => answer({ status: "reverted", block: 40, final: true }))
	await waitFor(() => expect(result.current.blocked("shield", OTHER)).toBeNull())
	expect(aztec).toHaveBeenCalledTimes(1)
})

test("two held shields one Refresh reads reverted are kept at once: one read final releases only itself, and the wait lasts for the other", async () => {
	let finalized = 39
	const LATER: Hex = `0x${"ef".repeat(32)}`
	const blockOf = (h: Hex) => (h === TX_HASH ? 40 : 44)
	const aztec = vi.fn<ReceiptPort["aztec"]>(async (h) => ({ status: "reverted", block: blockOf(h), final: finalized >= blockOf(h) }))
	const { result, client } = tx({ receipts: receiptsOf(aztec), tips: { proven: () => 44, finalized: () => finalized } })
	await act(async () => {
		await result.current.run("shield", FROM, unanswered(), OPTS)
		await result.current.run("shield", OTHER, unanswered(LATER), OPTS)
	})
	await act(async () => {
		await result.current.check()
	})
	expect(result.current.blocked("shield", FROM)).toBe("WAIT_FINALITY")
	finalized = 40
	await readTip(client)
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(3))
	await act(async () => {})
	expect([aztec.mock.calls.at(-1), result.current.blocked("shield", FROM)]).toEqual([[TX_HASH], "WAIT_FINALITY"])
	finalized = 44
	await readTip(client)
	await waitFor(() => expect(result.current.blocked("shield", FROM)).toBeNull())
	expect(aztec.mock.calls.slice(2)).toEqual([[TX_HASH], [LATER]])
})

test("a held shield a Refresh reads reverted joins the wait, and lands as its own account's once read included", async () => {
	let finalized = 39
	let land: (v: bigint) => void = () => {}
	const aztec = vi
		.fn<ReceiptPort["aztec"]>()
		.mockResolvedValueOnce({ status: "reverted", block: 40, final: false })
		.mockResolvedValue({ status: "success" })
	const tips = { proven: () => 40, finalized: () => finalized }
	const { result, client } = tx({ receipts: receiptsOf(aztec), tips, reading: new Promise((r) => (land = r)) })
	await act(async () => {
		await result.current.run("shield", FROM, unanswered(), OPTS)
	})
	await act(async () => {
		await result.current.check()
	})
	expect(result.current.blocked("shield", OTHER)).toBe("WAIT_FINALITY")
	finalized = 40
	await readTip(client)
	await waitFor(() => expect(result.current.activity).toMatchObject({ action: "shield", from: FROM, stage: "included" }))
	expect(aztec.mock.calls).toEqual([[TX_HASH], [TX_HASH]])
	await act(async () => land(1n))
	await waitFor(() => expect(result.current.blocked("shield", OTHER)).toBeNull())
})

const BLOCK_HASH: Hex = `0x${"0e".repeat(32)}`
const START = 10_000n
const SLOT = 72
/** The last checkpointed time at which an unshield that reverted in a block stamped `START` can still land. */
const BOUND = START + 600n + BigInt(SLOT)
const revertedAt40 = { status: "reverted", block: 40, blockHash: BLOCK_HASH, final: false } as const
const view = (receipt: AztecReceipt, checkpointed: bigint, blockTime: bigint | null = START): RevertView => ({
	receipt,
	blockTime,
	checkpointed,
	slotSeconds: SLOT,
})

/** A send answered as reverted in block 40, with that block's hash. */
const revertedIn40 = async (on: SendHooks): Promise<Sent> => {
	on.handedOff()
	on.sent()
	return { status: "reverted", txHash: TX_HASH, block: 40, blockHash: BLOCK_HASH }
}

/** An unshield (or `action`) from FROM reverted in block 40; each read of the tip at `finalized` reads the next of `views`. */
async function narrow(
	views: (RevertView | Error)[],
	o: {
		finalized?: number
		aztec?: ReceiptPort["aztec"]
		action?: "unshield" | "exitPrivate"
		expiresAt?: bigint
		/** The answer names no block hash. */
		nameless?: boolean
	} = {},
) {
	const read = vi.fn<ReceiptPort["aztecRevertView"]>().mockRejectedValue(new Error("the node's socket closed"))
	for (const v of views) {
		if (v instanceof Error) read.mockRejectedValueOnce(v)
		else read.mockResolvedValueOnce(v)
	}
	const finalized = o.finalized ?? 39
	const aztec = o.aztec ?? vi.fn<ReceiptPort["aztec"]>().mockRejectedValue(new Error("unread"))
	const t = tx({
		receipts: receiptsOf(aztec, read),
		tips: { proven: () => finalized, finalized: () => finalized },
		reading: Promise.resolve(1n),
	})
	const { expiresAt } = o
	const send = async (on: SendHooks): Promise<Sent> => {
		await revertedIn40(on)
		const block = o.nameless ? {} : { blockHash: BLOCK_HASH }
		return { status: "reverted", txHash: TX_HASH, block: 40, ...block, ...(expiresAt === undefined ? {} : { expiresAt }) }
	}
	await act(async () => {
		await t.result.current.run(o.action ?? "unshield", FROM, send, OPTS)
	})
	await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
	await act(async () => {})
	/** Reads the tip again and waits for its view to be read and acted on. */
	const next = async () => {
		const n = read.mock.calls.length
		await readTip(t.client)
		await waitFor(() => expect(read).toHaveBeenCalledTimes(n + 1))
		await act(async () => {})
	}
	return { ...t, read, next }
}

test("a reverted unshield holds unshield and private exit for every account, from before the page renders it, and nothing else, claims included", async () => {
	const { result } = tx({ receipts: receiptsOf(vi.fn<ReceiptPort["aztec"]>(), () => new Promise(() => {})) })
	let early: unknown
	await act(async () => {
		await result.current.run("unshield", FROM, revertedIn40, OPTS)
		early = await result.current.run("exitPrivate", OTHER, landing, OPTS)
	})
	const b = result.current.blocked
	expect([early, b("unshield", FROM), b("exitPrivate", OTHER)]).toEqual([
		{ ok: false, code: "WAIT_REVERTED" },
		"WAIT_REVERTED",
		"WAIT_REVERTED",
	])
	expect([
		b("transferPrivate", FROM),
		b("shield", FROM),
		b("openRequest", FROM),
		b("exitPublic", FROM),
		result.current.claimBlocked(FROM),
	]).toEqual([null, null, null, null, null])
})

test("a reverted private exit also holds the public exit for every account, with its own reason, and opens it with the rest at its deadline", async () => {
	const { result, next } = await narrow(
		[view(revertedAt40, START), view({ status: "dropped" }, BOUND + 1n), view({ status: "dropped" }, BOUND + 1n)],
		{ action: "exitPrivate" },
	)
	let early: unknown
	await act(async () => {
		early = await result.current.run("exitPublic", OTHER, landing, OPTS)
	})
	const b = () => [
		result.current.blocked("exitPublic", FROM),
		result.current.blocked("unshield", OTHER),
		result.current.claimBlocked(FROM),
	]
	expect([early, ...b()]).toEqual([{ ok: false, code: "WAIT_LABEL_WITHDRAW" }, "WAIT_LABEL_WITHDRAW", "WAIT_REVERTED", null])
	await next()
	await next()
	await waitFor(() => expect(b()).toEqual([null, null, null]))
})

test.each([
	{ first: "unshield", second: "shield", closed: "unshield", code: "WAIT_FINALITY" },
	{ first: "exitPublic", second: "exitPrivate", closed: "exitPublic", code: "WAIT_PUBLIC_WITHDRAW" },
] as const)(
	"an action two kept reverts close shows the reason of the one no clock ends: $first then $second",
	async ({ first, second, closed, code }) => {
		const { result } = tx({ receipts: receiptsOf(vi.fn<ReceiptPort["aztec"]>(), () => new Promise(() => {})) })
		await act(async () => {
			await result.current.run(first, FROM, revertedIn40, OPTS)
			await result.current.run(second, FROM, revertingAt(41, `0x${"cd".repeat(32)}`), OPTS)
		})
		expect([result.current.blocked(closed, FROM), result.current.reverting(closed, FROM)]).toEqual([code, code])
	},
)

test.each([
	{
		end: "its block is final and its receipt still reverted there",
		receipt: { status: "reverted", block: 40, final: true },
		landed: undefined,
	},
	{ end: "its receipt reads it included", receipt: { status: "success" }, landed: false },
] as const)(
	"a reverted public exit holds a public exit from its own account only, reads no deadline view, and opens once $end",
	async ({ receipt, landed }) => {
		let finalized = 39
		const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue(receipt)
		const read = vi.fn<ReceiptPort["aztecRevertView"]>().mockReturnValue(new Promise(() => {}))
		const { result, client } = tx({ receipts: receiptsOf(aztec, read), tips: { proven: () => 40, finalized: () => finalized } })
		let outcome: unknown
		await act(async () => {
			outcome = await result.current.run("exitPublic", FROM, revertedIn40, OPTS)
		})
		const r = () => result.current
		let again: unknown
		await act(async () => {
			again = await r().run("exitPublic", FROM, landing, OPTS)
		})
		expect([outcome, again]).toEqual([
			{ ok: false, code: "PUBLIC_WITHDRAW_REVERTED", txHash: TX_HASH },
			{ ok: false, code: "WAIT_PUBLIC_WITHDRAW" },
		])
		const others = ["transferPrivate", "unshield", "shield", "ragequit", "exitPrivate", "openRequest", "payRequest"] as const
		expect([
			r().blocked("exitPublic", FROM),
			r().reverting("exitPublic", FROM),
			r().blocked("exitPublic", OTHER),
			r().blocked("exitPublic", null),
			r().claimBlocked(FROM),
			...others.map((a) => r().blocked(a, FROM)),
		]).toEqual(["WAIT_PUBLIC_WITHDRAW", "WAIT_PUBLIC_WITHDRAW", null, null, null, ...others.map(() => null)])
		await readTip(client)
		expect([aztec.mock.calls.length, r().blocked("exitPublic", FROM)]).toEqual([0, "WAIT_PUBLIC_WITHDRAW"])
		finalized = 40
		await readTip(client)
		await waitFor(() => expect(r().blocked("exitPublic", FROM)).toBeNull())
		expect([read.mock.calls.length, r().landedLater.get(TX_HASH)]).toEqual([0, landed])
	},
)

// Fails if a send that may still land is kept from other accounts' reviews, or holds their payments: it is a warning there.
test("a send that may still land shows to every other account and holds none of their sends, until it ends", async () => {
	const { result } = tx({ receipts: included() })
	await act(async () => {
		await result.current.run("exitPrivate", FROM, unanswered(), OPTS)
	})
	const r = () => result.current
	expect([
		r().heldElsewhere(OTHER),
		r().heldElsewhere(FROM),
		r().blocked("exitPrivate", OTHER),
		r().blocked("payRequest", OTHER),
	]).toEqual([[FROM], [], null, null])
	await act(async () => {
		await r().check()
	})
	expect(r().heldElsewhere(OTHER)).toEqual([])
})

// Fails if a reverted payment leaves Pay open on another account, where a new code shares nothing with it, or closes
// anything but payments.
test.each([
	{
		end: "its block is final and its receipt still reverted there",
		receipt: { status: "reverted", block: 40, final: true },
		landed: undefined,
	},
	{ end: "its receipt reads it included", receipt: { status: "success" }, landed: false },
] as const)("a reverted payment holds payments from every account, and nothing else, until $end", async ({ receipt, landed }) => {
	let finalized = 39
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue(receipt)
	const { result, client } = tx({ receipts: receiptsOf(aztec), tips: { proven: () => 40, finalized: () => finalized } })
	let outcome: unknown
	await act(async () => {
		outcome = await result.current.run("payRequest", FROM, revertedIn40, OPTS)
	})
	const r = () => result.current
	const others = ["transferPrivate", "unshield", "shield", "ragequit", "exitPublic", "exitPrivate", "openRequest"] as const
	expect(outcome).toEqual({ ok: false, code: "PAYMENT_REVERTED", txHash: TX_HASH })
	expect([
		r().blocked("payRequest", FROM),
		r().blocked("payRequest", OTHER),
		r().claimBlocked(OTHER),
		...others.map((a) => r().blocked(a, OTHER)),
	]).toEqual(["WAIT_PAYMENT", "WAIT_PAYMENT", null, ...others.map(() => null)])
	await readTip(client)
	expect(r().blocked("payRequest", OTHER)).toBe("WAIT_PAYMENT")
	finalized = 40
	await readTip(client)
	await waitFor(() => expect(r().blocked("payRequest", OTHER)).toBeNull())
	expect(r().landedLater.get(TX_HASH)).toBe(landed)
})

test("a reverted public exit read dropped once its block is final keeps its hold, as a block to come may still carry it", async () => {
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "dropped" })
	const { result, client } = tx({ receipts: receiptsOf(aztec), tips: { proven: () => 40, finalized: () => 40 } })
	await act(async () => {
		await result.current.run("exitPublic", FROM, revertedIn40, OPTS)
	})
	await readTip(client)
	await waitFor(() => expect(aztec).toHaveBeenCalled())
	await act(async () => {})
	expect(result.current.blocked("exitPublic", FROM)).toBe("WAIT_PUBLIC_WITHDRAW")
})

test("a reverted shield's hold has no deadline, block hash or not: it reads no view, and views past the deadline would not end it", async () => {
	const read = vi.fn<ReceiptPort["aztecRevertView"]>().mockResolvedValue(view({ status: "dropped" }, BOUND + 1n))
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockRejectedValue(new Error("unread"))
	const t = tx({ receipts: receiptsOf(aztec, read), tips: { proven: () => 39, finalized: () => 39 }, reading: Promise.resolve(1n) })
	await act(async () => {
		await t.result.current.run("shield", FROM, revertedIn40, OPTS)
	})
	for (let k = 0; k < 3; k++) await readTip(t.client)
	expect(t.reads.count).toBeGreaterThanOrEqual(3)
	expect([read.mock.calls.length, t.result.current.blocked("shield", OTHER)]).toEqual([0, "WAIT_FINALITY"])
})

test("the narrow hold ends only on a second view past the deadline, reverted or dropped, read right after another; a failed read, one at the deadline or a pending one starts the count again", async () => {
	const { result, read, next } = await narrow([
		view(revertedAt40, BOUND),
		view(revertedAt40, BOUND + 1n),
		new Error("the node's socket closed"),
		view({ status: "dropped" }, BOUND + 1n),
		view({ status: "pending" }, BOUND + 1n),
		view({ status: "dropped" }, BOUND + 1n),
		view({ status: "dropped" }, BOUND),
		view({ status: "dropped" }, BOUND + 1n),
		view({ status: "dropped" }, BOUND + 1n),
	])
	const held = () => result.current.blocked("unshield", OTHER)
	const seen = [held()]
	for (let k = 0; k < 7; k++) {
		await next()
		seen.push(held())
	}
	expect(seen).toEqual(Array(8).fill("WAIT_REVERTED"))
	await next()
	await waitFor(() => expect(held()).toBeNull())
	expect(read.mock.calls.every(([tx, block]) => tx === TX_HASH && block === BLOCK_HASH)).toBe(true)
})

test("the narrow hold ends at the send's own deadline when the page read it, before the bound its block's time gives", async () => {
	const expiresAt = START + 300n
	const past = expiresAt + BigInt(SLOT) + 1n
	const { result, read, next } = await narrow(
		[view(revertedAt40, START), view({ status: "dropped" }, past - 1n), view({ status: "dropped" }, past), view(revertedAt40, past)],
		{ expiresAt },
	)
	const held = () => result.current.blocked("unshield", OTHER)
	await next()
	await next()
	expect(held(), "the first view past it starts the count").toBe("WAIT_REVERTED")
	await next()
	await waitFor(() => expect(held()).toBeNull())
	expect(past).toBeLessThan(BOUND)
	// The deadline needs no block, so no view asks for one that could fail it.
	expect(read.mock.calls.every(([tx, block]) => tx === TX_HASH && block === undefined)).toBe(true)
})

test("a narrow hold with the send's own deadline but no block hash is read on every tip read and ends past that deadline", async () => {
	const expiresAt = START + 300n
	const past = expiresAt + BigInt(SLOT) + 1n
	const reverted = { status: "reverted", block: 40, final: false } as const
	const { result, read, next } = await narrow([view(reverted, past, null), view({ status: "dropped" }, past, null)], {
		expiresAt,
		nameless: true,
	})
	await next()
	await waitFor(() => expect(result.current.blocked("unshield", OTHER)).toBeNull())
	expect(read.mock.calls).toEqual([
		[TX_HASH, undefined],
		[TX_HASH, undefined],
	])
})

test("an included view past the deadline whose landing finds the lock taken starts no count: the next view past it keeps the hold", async () => {
	const { lock, read, next } = await narrow([
		view(revertedAt40, START),
		view({ status: "success" }, BOUND + 1n),
		view({ status: "dropped" }, BOUND + 1n),
		view({ status: "dropped" }, BOUND + 1n),
	])
	const free = lock.take("send")
	onTestFinished(() => free?.())
	await next()
	await next()
	// Still kept, so the next tip read reads it again.
	await next()
	expect(read).toHaveBeenCalledTimes(4)
})

test("the narrow hold's clock keeps the first time read for its block, whatever a later view of that hash says", async () => {
	const EARLY = START - 10_000n
	const { result, next } = await narrow([
		view(revertedAt40, START),
		view({ status: "dropped" }, BOUND, EARLY),
		view({ status: "dropped" }, BOUND, EARLY),
		view({ status: "dropped" }, BOUND, null),
		view({ status: "dropped" }, BOUND, null),
	])
	for (let k = 0; k < 4; k++) await next()
	expect(result.current.blocked("unshield", OTHER)).toBe("WAIT_REVERTED")
})

test("the narrow hold's clock starts only from the time read for the revert's own block hash, or for the block a replacement reverted it in again", async () => {
	const AGAIN: Hex = `0x${"0f".repeat(32)}`
	const far = START + 100_000n
	const { result, read, next } = await narrow([
		// A server behind that block, or past a rollback, has none with its hash: no clock, however late its tip.
		view(revertedAt40, far, null),
		view({ status: "reverted", block: 40, final: false }, far, null),
		view({ status: "reverted", block: 41, blockHash: AGAIN, final: false }, far, null),
		view({ status: "dropped" }, BOUND, START),
		view({ status: "dropped" }, BOUND + 1n, START),
		view({ status: "dropped" }, BOUND + 1n, START),
	])
	const held = () => result.current.blocked("exitPrivate", FROM)
	const seen = [held()]
	for (let k = 0; k < 4; k++) {
		await next()
		seen.push(held())
	}
	expect(seen).toEqual(Array(5).fill("WAIT_REVERTED"))
	await next()
	await waitFor(() => expect(held()).toBeNull())
	expect(read.mock.calls.map(([, block]) => block)).toEqual([BLOCK_HASH, BLOCK_HASH, BLOCK_HASH, AGAIN, AGAIN, AGAIN])
})

test("before the deadline, a revert the node marks final releases the narrow hold once the finalized tip reaches its block, and one read included lands", async () => {
	const ahead = await narrow([view({ ...revertedAt40, final: true }, START + 60n)])
	expect(ahead.result.current.blocked("unshield", OTHER), "a finalized tip below its block").toBe("WAIT_REVERTED")
	const final = await narrow([view({ ...revertedAt40, final: true }, START + 60n)], { finalized: 40 })
	await waitFor(() => expect(final.result.current.blocked("unshield", OTHER)).toBeNull())

	const included = await narrow([view({ status: "success" }, START + 60n)])
	await waitFor(() => expect(included.result.current.landedLater.get(TX_HASH)).toBe(true))
	expect(included.result.current.blocked("unshield", OTHER)).toBeNull()
})

test("a narrow hold whose view fails reads the receipt alone once the finalized tip reaches its block, as the finality wait does", async () => {
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ ...revertedAt40, final: true })
	const early = await narrow([new Error("batch refused")], { aztec })
	expect([aztec.mock.calls.length, early.result.current.blocked("unshield", OTHER)]).toEqual([0, "WAIT_REVERTED"])
	for (const finalized of [40, 41]) {
		const final = await narrow([new Error("batch refused")], { aztec, finalized })
		await waitFor(() => expect(final.result.current.blocked("unshield", OTHER), `finalized ${finalized}`).toBeNull())
	}
	// A replacement it reverted in again, read while the clock has no start, is what the next view reads by.
	const AGAIN: Hex = `0x${"0f".repeat(32)}`
	const moved = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "reverted", block: 41, blockHash: AGAIN, final: false })
	const replaced = await narrow([new Error("batch refused")], { aztec: moved, finalized: 40 })
	await waitFor(() => expect(moved).toHaveBeenCalledTimes(1))
	await act(async () => {})
	await replaced.next()
	expect(replaced.read.mock.calls.map(([, block]) => block)).toEqual([BLOCK_HASH, AGAIN])
	// One that names no block leaves the hash it has.
	const nameless = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "reverted", block: 40, final: false })
	const kept = await narrow([new Error("batch refused")], { aztec: nameless, finalized: 40 })
	await waitFor(() => expect(nameless).toHaveBeenCalledTimes(1))
	await act(async () => {})
	await kept.next()
	expect(kept.read.mock.calls.map(([, block]) => block)).toEqual([BLOCK_HASH, BLOCK_HASH])
})

test("a narrow hold answered without its block's hash takes the hash a later receipt's revert names, and reads views by it", async () => {
	const AGAIN: Hex = `0x${"0f".repeat(32)}`
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "reverted", block: 41, blockHash: AGAIN, final: false })
	const read = vi.fn<ReceiptPort["aztecRevertView"]>().mockReturnValue(new Promise(() => {}))
	const t = tx({ receipts: receiptsOf(aztec, read), tips: { proven: () => 40, finalized: () => 40 }, reading: Promise.resolve(1n) })
	const hashless = async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		on.sent()
		return { status: "reverted", txHash: TX_HASH, block: 40 }
	}
	await act(async () => {
		await t.result.current.run("unshield", FROM, hashless, OPTS)
	})
	await waitFor(() => expect(aztec).toHaveBeenCalledTimes(1))
	await act(async () => {})
	await readTip(t.client)
	await waitFor(() => expect(read).toHaveBeenCalledWith(TX_HASH, AGAIN))
	expect(t.result.current.blocked("unshield", OTHER)).toBe("WAIT_REVERTED")
})

test("Refresh keeps a held send it reads dropped held, as one it reads pending", async () => {
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "dropped" })
	const { result } = tx({ receipts: receiptsOf(aztec) })
	await act(async () => {
		await result.current.run("unshield", FROM, unanswered(), OPTS)
	})
	await act(async () => {
		await result.current.check()
	})
	expect([aztec.mock.calls.length, result.current.blocked("unshield", FROM)]).toEqual([1, "TX_UNSETTLED"])
})

const EXPIRES = 20_000n
const PAST = EXPIRES + BigInt(SLOT) + 1n
/** A send whose wait for its block ended unanswered, with the deadline the page read from the node's pool. */
const unansweredBy =
	(expiresAt?: bigint) =>
	async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		return { status: "unconfirmed", txHash: TX_HASH, ...(expiresAt === undefined ? {} : { expiresAt }) }
	}

// Fails if an unmined send or ragequit leaves Send open while it may still land, or if its own deadline does not end the
// hold: a dropped one would keep the account closed, leaving to Ethereum included, until a reload.
test.each(["transferPrivate", "ragequit"] as const)(
	"Refresh releases a held %s it reads dropped once two views put the checkpointed tip past its own deadline, and says it expired until dismissed",
	async (action) => {
		const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "dropped" })
		const read = vi.fn<ReceiptPort["aztecRevertView"]>().mockResolvedValue(view({ status: "dropped" }, PAST, null))
		const { result } = tx({ receipts: receiptsOf(aztec, read) })
		await act(async () => {
			await result.current.run(action, FROM, unansweredBy(EXPIRES), { ...OPTS, recipient: OTHER })
		})
		expect([result.current.blocked("transferPrivate", FROM), result.current.blocked("ragequit", FROM)]).toEqual([
			"TX_UNSETTLED",
			"TX_UNSETTLED",
		])
		await act(async () => {
			await result.current.check()
		})
		expect([result.current.blocked("transferPrivate", FROM), result.current.claimBlocked(FROM)]).toEqual([null, null])
		expect(read.mock.calls).toEqual([[TX_HASH], [TX_HASH]])
		expect(result.current.expired).toEqual([{ txHash: TX_HASH, from: FROM, action, amount: 5n, recipient: OTHER }])
		act(() => result.current.dismiss(TX_HASH))
		expect(result.current.expired).toEqual([])
	},
)

// Fails if an expiry notice reaches past its own transaction: a series' step that landed beside it, from the same
// notes' account, would read as undone, and the user would pay it again.
test("Refresh ends an expired send's hold beside one that landed, and names only the expired transaction", async () => {
	const LANDED: Hex = `0x${"12".repeat(32)}`
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "dropped" })
	const read = vi.fn<ReceiptPort["aztecRevertView"]>().mockResolvedValue(view({ status: "dropped" }, PAST, null))
	const { result } = tx({ receipts: receiptsOf(aztec, read) })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, async (on) => ({ ...(await landing(on)), txHash: LANDED }), OPTS)
	})
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unansweredBy(EXPIRES), OPTS)
	})
	await act(async () => {
		await result.current.check()
	})
	expect([result.current.blocked("transferPrivate", FROM), result.current.expired]).toEqual([
		null,
		[{ txHash: TX_HASH, from: FROM, action: "transferPrivate", amount: 5n }],
	])
	expect(read.mock.calls.flat()).not.toContain(LANDED)
})

test("Refresh asks the second view only once the first has returned", async () => {
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "dropped" })
	let answer = (_: RevertView) => {}
	const read = vi
		.fn<ReceiptPort["aztecRevertView"]>()
		.mockImplementationOnce(() => new Promise<RevertView>((r) => (answer = r)))
		.mockResolvedValue(view({ status: "dropped" }, PAST, null))
	const { result } = tx({ receipts: receiptsOf(aztec, read) })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unansweredBy(EXPIRES), OPTS)
	})
	let checked: Promise<unknown> = Promise.resolve()
	act(() => {
		checked = result.current.check()
	})
	await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
	await act(async () => {})
	expect(read).toHaveBeenCalledTimes(1)
	await act(async () => {
		answer(view({ status: "dropped" }, PAST, null))
		await checked
	})
	expect([read.mock.calls.length, result.current.blocked("transferPrivate", FROM)]).toEqual([2, null])
})

test.each([
	{ why: "its deadline was never read", expiresAt: undefined, views: [] as (RevertView | Error)[], asked: 0 },
	{
		why: "the tip is only at the deadline and a slot",
		expiresAt: EXPIRES,
		views: [view({ status: "dropped" }, PAST - 1n, null)],
		asked: 1,
	},
	{
		why: "the second view reads it pending",
		expiresAt: EXPIRES,
		views: [view({ status: "dropped" }, PAST, null), view({ status: "pending" }, PAST, null)],
		asked: 2,
	},
	{
		why: "the second view puts the tip back at the deadline and a slot",
		expiresAt: EXPIRES,
		views: [view({ status: "dropped" }, PAST, null), view({ status: "dropped" }, PAST - 1n, null)],
		asked: 2,
	},
	{
		why: "the second view reads it reverted",
		expiresAt: EXPIRES,
		views: [view({ status: "dropped" }, PAST, null), view({ status: "reverted", block: 40, final: false }, PAST, null)],
		asked: 2,
	},
	{ why: "the second view fails", expiresAt: EXPIRES, views: [view({ status: "dropped" }, PAST, null), new Error("down")], asked: 2 },
	{ why: "the view reads it included", expiresAt: EXPIRES, views: [view({ status: "success" }, PAST, null)], asked: 1 },
])("Refresh keeps a held send it reads dropped held when $why, and shows no expiry", async ({ expiresAt, views, asked }) => {
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue({ status: "dropped" })
	const read = vi.fn<ReceiptPort["aztecRevertView"]>()
	for (const v of views) {
		if (v instanceof Error) read.mockRejectedValueOnce(v)
		else read.mockResolvedValueOnce(v)
	}
	const { result } = tx({ receipts: receiptsOf(aztec, read) })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unansweredBy(expiresAt), OPTS)
	})
	await act(async () => {
		await result.current.check()
	})
	expect([result.current.blocked("transferPrivate", FROM), read.mock.calls.length, result.current.expired]).toEqual([
		"TX_UNSETTLED",
		asked,
		[],
	])
})

test.each(["transferPrivate", "openRequest"] as const)(
	"a reverted answer for a %s, a send with no public step, keeps the account held with its hash",
	async (action) => {
		const { result } = tx()
		const reverting = async (on: SendHooks): Promise<Sent> => {
			on.handedOff()
			on.sent()
			return { status: "reverted", txHash: TX_HASH, block: 40 }
		}
		let outcome: { ok: boolean; code?: string; txHash?: Hex } = { ok: true }
		await act(async () => {
			outcome = (await result.current.run(action, FROM, reverting, OPTS)) as typeof outcome
		})
		expect([outcome.ok, UNCONFIRMED.has(outcome.code as UiCode), outcome.txHash]).toEqual([false, true, TX_HASH])
		expect([result.current.blocked(action, FROM), result.current.claimBlocked(FROM)]).toEqual(["TX_UNSETTLED", "TX_UNSETTLED"])
	},
)

test.each([
	{ action: "exitPublic", closes: ["WAIT_PUBLIC_WITHDRAW", null] },
	{ action: "exitPrivate", closes: ["WAIT_LABEL_WITHDRAW", "WAIT_LABEL_WITHDRAW"] },
] as const)(
	"a held $action that Refresh reads reverted holds the public exit as one answered reverted does",
	async ({ action, closes }) => {
		const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue(revertedAt40)
		const { result } = tx({ receipts: receiptsOf(aztec, () => new Promise(() => {})) })
		await act(async () => {
			await result.current.run(action, FROM, unanswered(), OPTS)
		})
		await act(async () => {
			await result.current.check()
		})
		expect([result.current.blocked("exitPublic", FROM), result.current.blocked("exitPublic", OTHER)]).toEqual(closes)
	},
)

test.each([
	{ action: "exitPublic", code: "WAIT_LABEL_WITHDRAW" },
	{ action: "unshield", code: "WAIT_REVERTED" },
] as const)(
	"a wait a Refresh installs while a $action is being prepared refuses it at its handoff, before the wallet is asked",
	async ({ action, code }) => {
		const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue(revertedAt40)
		const { result } = tx({ receipts: receiptsOf(aztec, () => new Promise(() => {})) })
		await act(async () => {
			await result.current.run("exitPrivate", FROM, unanswered(), OPTS)
		})
		let prepared = () => {}
		const ready = new Promise<void>((r) => (prepared = r))
		const handoff = vi.fn()
		const preparing = async (on: SendHooks): Promise<Sent> => {
			await ready
			guarded({ epoch: 0, handoff }, () => true, on).handoff()
			return { status: "success", txHash: TX_HASH }
		}
		let pending: Promise<unknown> = Promise.resolve()
		await act(async () => {
			pending = result.current.run(action, OTHER, preparing, OPTS)
		})
		await act(async () => {
			await result.current.check()
		})
		let outcome: unknown
		await act(async () => {
			prepared()
			outcome = await pending
		})
		expect([outcome, handoff.mock.calls.length]).toEqual([{ ok: false, code }, 0])
	},
)

test("Refresh keeps a held send with no public step held on a reverted receipt, and releases a held unshield on one into the narrow hold, read by that block's hash", async () => {
	const aztec = vi.fn<ReceiptPort["aztec"]>().mockResolvedValue(revertedAt40)
	const read = vi.fn<ReceiptPort["aztecRevertView"]>().mockReturnValue(new Promise(() => {}))
	const { result, client } = tx({ receipts: receiptsOf(aztec, read), tips: { proven: () => 39, finalized: () => 39 } })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unanswered(), OPTS)
		await result.current.run("unshield", OTHER, unanswered(), OPTS)
	})
	await act(async () => {
		await result.current.check()
	})
	expect([
		result.current.blocked("transferPrivate", FROM),
		result.current.blocked("transferPrivate", OTHER),
		result.current.blocked("exitPrivate", OTHER),
	]).toEqual(["TX_UNSETTLED", null, "WAIT_REVERTED"])
	await readTip(client)
	await waitFor(() => expect(read).toHaveBeenCalledWith(TX_HASH, BLOCK_HASH))
})

test("a revert already holds a claim when the send lock frees, before the page renders it", async () => {
	const { result } = tx()
	const reverting = async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		on.sent()
		return { status: "reverted", txHash: TX_HASH, block: 40 }
	}
	let early: unknown
	await act(async () => {
		await result.current.run("shield", FROM, reverting, OPTS)
		early = result.current.claimBlocked(FROM)
	})
	expect(early).toBe("WAIT_FINALITY")
})

test("a recipient is known per sender, as a first contact's handshake is", async () => {
	const { result } = tx()
	const to = `0x${"2d".repeat(32)}` as AztecAddress
	await act(async () => {
		await result.current.run("transferPrivate", FROM, landing, { ...OPTS, recipient: to })
	})
	expect([result.current.isNewRecipient(FROM, to), result.current.isNewRecipient(ACCOUNTS.sender as AztecAddress, to)]).toEqual([
		false,
		true,
	])
})

test("forgetting recipients makes every recipient new again, and leaves a held send held", async () => {
	const { result } = tx()
	const to = `0x${"2d".repeat(32)}` as AztecAddress
	await act(async () => {
		await result.current.run("transferPrivate", FROM, landing, { ...OPTS, recipient: to })
		await result.current.run("unshield", ACCOUNTS.sender as AztecAddress, unanswered(), OPTS)
	})
	act(() => result.current.forgetRecipients())
	expect([result.current.isNewRecipient(FROM, to), result.current.blocked("unshield", ACCOUNTS.sender as AztecAddress)]).toEqual([
		true,
		"TX_UNSETTLED",
	])
})

test("a send begun before recipients were forgotten lands without making its recipient known again, whether it answers or a Refresh lands it", async () => {
	const { result } = tx({ receipts: included() })
	let answer: (s: Sent) => void = () => {}
	const late = async (on: SendHooks): Promise<Sent> => {
		on.handedOff()
		return new Promise((ok) => (answer = ok))
	}
	let running: Promise<unknown> = Promise.resolve()
	act(() => {
		running = result.current.run("transferPrivate", FROM, late, { ...OPTS, recipient: OTHER })
	})
	act(() => result.current.forgetRecipients())
	await act(async () => {
		answer({ status: "success", txHash: TX_HASH })
		await running
	})
	expect(result.current.isNewRecipient(FROM, OTHER)).toBe(true)
	const sender = ACCOUNTS.sender as AztecAddress
	await act(async () => {
		await result.current.run("transferPrivate", sender, unanswered(), { ...OPTS, recipient: OTHER })
	})
	act(() => result.current.forgetRecipients())
	await act(async () => {
		await result.current.check()
	})
	expect([result.current.blocked("transferPrivate", sender), result.current.isNewRecipient(sender, OTHER)]).toEqual([null, true])
})

test("check returns nothing for a receipt read whose chunk failed to load: the send stays held, and a later check reads it again", async () => {
	const aztec = vi
		.fn<ReceiptPort["aztec"]>()
		.mockRejectedValueOnce(new BridgeFailure("PAGE_LOAD_FAILED"))
		.mockResolvedValueOnce({ status: "success" })
	const { result } = tx({ receipts: receiptsOf(aztec) })
	await act(async () => {
		await result.current.run("unshield", FROM, unanswered(), OPTS)
	})
	expect(result.current.blocked("unshield", FROM)).toBe("TX_UNSETTLED")
	await act(async () => {
		await result.current.check()
	})
	expect(result.current.blocked("unshield", FROM)).toBe("TX_UNSETTLED")
	await act(async () => {
		await result.current.check()
	})
	expect(aztec.mock.calls).toEqual([[TX_HASH], [TX_HASH]])
	expect(result.current.blocked("unshield", FROM)).toBe(null)
})

test("a held send read included while the page's send is taken stays held, and the next Refresh lands it", async () => {
	const { result, lock } = tx({ receipts: included() })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unanswered(), { ...OPTS, recipient: OTHER })
	})
	const release = lock.take("claim")
	await act(async () => {
		await result.current.check()
	})
	act(() => release?.())
	expect([result.current.blocked("transferPrivate", FROM), result.current.isNewRecipient(FROM, OTHER)]).toEqual(["TX_UNSETTLED", true])
	await act(async () => {
		await result.current.check()
	})
	expect([result.current.blocked("transferPrivate", FROM), result.current.isNewRecipient(FROM, OTHER)]).toEqual([null, false])
})

test("one Refresh that reads two held sends included lands them in turn, each shown as included under the lock", async () => {
	let land: (v: bigint) => void = () => {}
	const { result, lock } = tx({ receipts: included(), reading: new Promise((r) => (land = r)) })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unanswered(), OPTS)
		await result.current.run("unshield", OTHER, unanswered(), OPTS)
	})
	const holders: unknown[] = []
	lock.subscribe(() => holders.push(lock.holder()))
	let checked: Promise<void> = Promise.resolve()
	await act(async () => {
		checked = result.current.check()
	})
	expect([result.current.activity?.from, result.current.activity?.stage, holders]).toEqual([FROM, "included", ["send"]])
	await act(async () => {
		land(1n)
		await checked
	})
	expect(holders).toEqual(["send", null, "send", null])
	expect([result.current.activity, result.current.blocked("unshield", FROM), result.current.blocked("unshield", OTHER)]).toEqual([
		null,
		null,
		null,
	])
})

test("a held send's receipt read that never returns holds back no other held send in the same Refresh", async () => {
	const slow: Hex = `0x${"cd".repeat(32)}`
	const aztec = vi.fn<ReceiptPort["aztec"]>((h) => (h === slow ? new Promise(() => {}) : Promise.resolve({ status: "success" })))
	const { result } = tx({ receipts: receiptsOf(aztec) })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unanswered(slow), OPTS)
		await result.current.run("unshield", OTHER, unanswered(), OPTS)
	})
	await act(async () => {
		void result.current.check()
	})
	await waitFor(() => expect(result.current.blocked("unshield", OTHER)).toBeNull())
	expect(result.current.blocked("transferPrivate", FROM)).toBe("TX_UNSETTLED")
})

test("a landing that fails holds back no other held send the same Refresh reads included, and fails that Refresh", async () => {
	// A timer that breaks its contract and rejects: the one way a landing can fail.
	const timer: Timer = { now: () => 0, sleep: () => Promise.reject(new Error("the timer failed")) }
	const { result, lock } = tx({ receipts: included(), reading: new Promise(() => {}), timer })
	await act(async () => {
		await result.current.run("transferPrivate", FROM, unanswered(), OPTS)
		await result.current.run("unshield", OTHER, unanswered(), OPTS)
	})
	let failed: unknown
	await act(async () => {
		await result.current.check().catch((e: unknown) => (failed = e))
	})
	await waitFor(() => expect(result.current.blocked("unshield", OTHER)).toBeNull())
	expect([failed, result.current.blocked("unshield", FROM), result.current.activity, lock.holder()]).toEqual([
		new Error("the timer failed"),
		null,
		null,
		null,
	])
})

test("a landed send keeps its lock and its pending change through the stages until its account's balances are read again", async () => {
	let land: (v: bigint) => void = () => {}
	const { result } = tx({ reading: new Promise((r) => (land = r)) })
	const stages: Stage[] = []
	let outcome: Promise<unknown> = Promise.resolve()
	await act(async () => {
		outcome = result.current.run("unshield", FROM, landing, { ...OPTS, onStage: (s) => stages.push(s) })
	})
	expect(stages).toEqual(["wallet", "sent", "included"])
	expect(result.current.activity?.stage).toBe("included")
	expect(result.current.blocked("transferPrivate", FROM)).toBe("TX_BUSY")
	await act(async () => land(1n))
	await expect(outcome).resolves.toEqual({ ok: true, read: true })
	expect(result.current.activity).toBeNull()
	expect(result.current.blocked("transferPrivate", FROM)).toBeNull()
})

test("a re-read that fails says the balances were not read", async () => {
	const failed = Promise.reject(new Error("the wallet's read failed"))
	failed.catch(() => {})
	const { result } = tx({ reading: failed })
	let outcome: unknown
	await act(async () => {
		outcome = await result.current.run("unshield", FROM, landing, OPTS)
	})
	expect(outcome).toEqual({ ok: true, read: false })
})

test("a re-read that never lands lets the send go after READ_WAIT_MS, saying the balances were not read, and stops listening", async () => {
	const { result, control, client } = tx({ reading: new Promise(() => {}) })
	let outcome: Promise<unknown> = Promise.resolve()
	await act(async () => {
		outcome = result.current.run("unshield", FROM, landing, OPTS)
	})
	expect(result.current.activity?.stage).toBe("included")
	// The fixture clock moves 12 s per Ethereum block.
	await act(async () => control.advance(Math.ceil(READ_WAIT_MS / 12_000)))
	await expect(outcome).resolves.toEqual({ ok: true, read: false })
	expect(result.current.activity).toBeNull()
	expect(client.getQueryCache().hasListeners()).toBe(false)
})

test("a balance read that lands while the send is out gives way once its data changed, as a poll can see the send first", async () => {
	const { result, client } = tx()
	const poll = (balance: bigint) => act(() => client.fetchQuery({ queryKey: BALANCES, queryFn: async () => [{ label: 7n, balance }] }))
	await poll(40n)
	let land: () => void = () => {}
	const landed = new Promise<void>((r) => (land = r))
	let outcome: Promise<unknown> = Promise.resolve()
	await act(async () => {
		const send = async (on: SendHooks): Promise<Sent> => {
			await landing(on)
			await landed
			return { status: "success", txHash: TX_HASH }
		}
		outcome = result.current.run("unshield", FROM, send, OPTS)
	})
	await poll(40n)
	expect(result.current.activity?.read).toBeUndefined()
	await poll(35n)
	expect(result.current.activity?.read).toEqual(["balances"])
	await act(async () => land())
	await outcome
})

test("a read already out with no data when the send lands is dropped and read again", async () => {
	const { result, client } = tx({ reading: Promise.resolve(1n) })
	void client.fetchQuery({ queryKey: BALANCES, queryFn: () => new Promise<bigint>(() => {}) }).catch(() => {})
	let outcome: unknown
	await act(async () => {
		outcome = await result.current.run("unshield", FROM, landing, OPTS)
	})
	expect(outcome).toEqual({ ok: true, read: true })
})

test("a re-read whose queries are cleared, as a forget does, lets the send go at once, unread", async () => {
	const { result, client } = tx({ reading: new Promise(() => {}) })
	let outcome: Promise<unknown> = Promise.resolve()
	await act(async () => {
		outcome = result.current.run("unshield", FROM, landing, OPTS)
	})
	await waitFor(() => expect(client.isFetching({ queryKey: BALANCES })).toBe(1))
	await act(async () => client.clear())
	await expect(outcome).resolves.toEqual({ ok: true, read: false })
	expect(result.current.activity).toBeNull()
})
