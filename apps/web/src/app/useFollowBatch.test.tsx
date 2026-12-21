// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react"
import { afterEach, expect, test, vi } from "vitest"
import type { BridgeDriver, Dispatch } from "../data/bridge-driver"
import type { BatchPick, BridgeEvent, BridgeMachine } from "../data/bridge-machine"
import type { BridgeRecordView } from "../data/stack-types"
import { type FollowWait, useFollowBatch } from "./useBridgeFlow"

afterEach(cleanup)

const message = (n: string) => ({ l1TxHash: `0x${n.repeat(32)}`, messageKey: `0x${n.repeat(32)}` }) as BridgeRecordView["receipt"]
const pick = (claim: "waiting" | "ready", receipt: string) =>
	({
		note: 1n,
		amount: 5n,
		state: "bridged",
		claim,
		record: { id: "r1", nullifier: 9n, amount: 5n, step: "mined", receipt: message(receipt) },
	}) as BatchPick
const machine = (p: BatchPick) => ({ batch: { picks: [p], running: false } }) as unknown as BridgeMachine

// Fails if a pick read again under another receipt, as a failed claim chunk's reread leaves it, is never waited
// on because its note was waited on once in the run, or if the earlier wait's late answer lands on it.
test("a pick read again under another receipt is waited on anew, and the earlier wait's answer no longer reaches it", () => {
	const answers: Dispatch[] = []
	const followBatch = vi.fn(async (_picks: readonly BatchPick[], on: Dispatch) => void answers.push(on))
	const dispatch = vi.fn((_e: BridgeEvent) => {})
	const deps = {
		driver: { followBatch } as unknown as BridgeDriver,
		dispatch,
		run: { current: new AbortController() },
		following: { current: new Map<bigint, FollowWait>() },
	}
	const hook = renderHook((p: BatchPick) => useFollowBatch({ ...deps, machine: machine(p) }), { initialProps: pick("waiting", "a1") })
	hook.rerender(pick("ready", "a1"))
	hook.rerender(pick("waiting", "a2"))
	expect(followBatch.mock.calls.map(([picks]) => picks.map((p) => p.record?.receipt))).toEqual([[message("a1")], [message("a2")]])
	const ready: BridgeEvent = { type: "picks", picks: [{ note: 1n, claim: "ready" }] }
	answers[0]?.(ready)
	expect(dispatch).not.toHaveBeenCalled()
	answers[1]?.(ready)
	expect(dispatch).toHaveBeenCalledWith(ready)
})

// Fails if a pick read back under a receipt it was waited on under earlier in the run, after a wait under another (a
// failed chunk's reread, then a reading that restores it), is never waited on again, or if an earlier wait still lands.
test("a pick read back under an earlier receipt is waited on again, and only that latest wait's answer reaches it", () => {
	const answers: Dispatch[] = []
	const followBatch = vi.fn(async (_picks: readonly BatchPick[], on: Dispatch) => void answers.push(on))
	const dispatch = vi.fn((_e: BridgeEvent) => {})
	const deps = {
		driver: { followBatch } as unknown as BridgeDriver,
		dispatch,
		run: { current: new AbortController() },
		following: { current: new Map<bigint, FollowWait>() },
	}
	const hook = renderHook((p: BatchPick) => useFollowBatch({ ...deps, machine: machine(p) }), { initialProps: pick("waiting", "a1") })
	hook.rerender(pick("ready", "a1"))
	hook.rerender(pick("waiting", "a2"))
	hook.rerender(pick("waiting", "a1"))
	const receipts = followBatch.mock.calls.map(([picks]) => picks.map((p) => p.record?.receipt))
	expect(receipts).toEqual([[message("a1")], [message("a2")], [message("a1")]])
	const ready: BridgeEvent = { type: "picks", picks: [{ note: 1n, claim: "ready" }] }
	answers[0]?.(ready)
	answers[1]?.(ready)
	expect(dispatch).not.toHaveBeenCalled()
	answers[2]?.(ready)
	expect(dispatch).toHaveBeenCalledWith(ready)
})
