import { describe, expect, test } from "vitest"
import type { AztecAddress, BridgeRecordView } from "./stack-types"
import {
	awaitsWallet,
	type BridgeEvent,
	type BridgeMachine,
	bridgeReducer,
	type Failure,
	holdsBridges,
	initialBridge,
	MAX_NOTICES,
	offerFor,
	showsBridge,
} from "./bridge-machine"
import type { Attempt } from "./ports"

const recipient = `0x${"1c".repeat(32)}` as AztecAddress
const attempt: Attempt = {
	seq: 1,
	owner: "0x0000000000000000000000000000000000000001",
	sender: "0x0000000000000000000000000000000000000002",
	demo: false,
	recipient,
	deployment: "d",
	chainId: 31337,
	epoch: 1,
	note: 7n,
	amount: 5n,
}
const binding = { recipient, epoch: 1, at: 0 }
const record = (step: BridgeRecordView["step"]): BridgeRecordView => ({ id: "r", nullifier: 9n, recipient, amount: 5n, step })
const fail = (code: Failure["code"], offer: Failure["offer"], during: Failure["during"] = "prepared"): BridgeEvent => ({
	type: "failed",
	failure: { code, offer, during },
})

const run = (...events: BridgeEvent[]) => events.reduce(bridgeReducer, initialBridge)
const S = {
	idle: () => initialBridge,
	ready: () => run({ type: "preflight" }, { type: "preflighted", binding }),
	starting: () => run({ type: "preflight" }, { type: "preflighted", binding }, { type: "submit", attempt }),
	proving: () => bridgeReducer(S.starting(), { type: "proving" }),
	sending: () => bridgeReducer(S.proving(), { type: "proved" }),
	submitted: () => bridgeReducer(S.sending(), { type: "handoff" }),
	mined: () => bridgeReducer(S.submitted(), { type: "record", record: record("mined") }),
	claimable: () => bridgeReducer(S.mined(), { type: "claimable" }),
	claiming: () => bridgeReducer(S.claimable(), { type: "claiming" }),
	pending: () => bridgeReducer(S.claiming(), { type: "claim-pending", txHash: "0xaa" }),
	claimed: () => bridgeReducer(S.claiming(), { type: "claimed" }),
}
const where = (m: BridgeMachine) => [m.step, m.phase]

describe("the bridge machine", () => {
	test("a stop saying a transaction went through that no pick holds stays through a claim's start, and goes once a reading places its last candidate", () => {
		const H = `0x${"cd".repeat(32)}` as const
		const m = run(
			{ type: "batch", attempts: [attempt, { ...attempt, seq: 2, note: 8n }] },
			{ type: "failed", failure: { code: "MINED_UNREAD", offer: "none", during: "prepared", l1TxHash: H } },
			{
				type: "batch-settled",
				picks: [
					{ note: 7n, state: "bridged", record: record("claimable"), claim: "ready" },
					{ note: 8n, state: "unconfirmed", code: "UNCERTAIN" },
				],
			},
		)
		const claiming = bridgeReducer(m, { type: "picks", picks: [{ note: 7n, claim: "sending" }] })
		expect(claiming.failure?.code).toBe("MINED_UNREAD")
		expect(bridgeReducer(claiming, { type: "picks", picks: [{ note: 8n, state: "open" }] }).failure).toBeNull()
	})

	// Fails if a claim the page says not to try again can start again, or a reading of its notes clears the stop.
	test("a claim stopped with no offer starts no claim, and its stop outlives its notes' reads", () => {
		const untrusted = { code: "SIGNER_UNTRUSTED", during: "claiming", offer: "none" } as const
		const single = bridgeReducer(S.claiming(), { type: "failed", failure: untrusted })
		expect(bridgeReducer(single, { type: "claiming" })).toBe(single)
		const batch = run(
			{ type: "batch", attempts: [attempt] },
			{ type: "batch-settled", picks: [{ note: 7n, state: "bridged", record: record("claimable"), claim: "ready" }] },
			{ type: "failed", failure: untrusted },
		)
		expect(offerFor("SIGNER_UNTRUSTED")).toBe("none")
		expect(bridgeReducer(batch, { type: "picks", picks: [{ note: 7n, claim: "ready" }] }).failure).toEqual(untrusted)
		// Once Check again reads the last pick claimed, from another tab, no claim is left to withhold and the stop goes.
		const done = bridgeReducer(batch, { type: "picks", picks: [{ note: 7n, state: "claimed", record: record("claimed") }] })
		expect([done.failure, done.phase]).toEqual([null, "idle"])
		// With two notes, the stop stands while one is still ready to claim, and goes only once both read claimed.
		const pair = run(
			{ type: "batch", attempts: [attempt, { ...attempt, seq: 2, note: 8n }] },
			{
				type: "batch-settled",
				picks: [7n, 8n].map((note) => ({ note, state: "bridged" as const, record: record("claimable"), claim: "ready" as const })),
			},
			{ type: "failed", failure: untrusted },
		)
		const claimed = (note: bigint) => ({ note, state: "claimed" as const, record: record("claimed") })
		const half = bridgeReducer(pair, { type: "picks", picks: [claimed(7n)] })
		expect(half.failure).toEqual(untrusted)
		expect(bridgeReducer(half, { type: "picks", picks: [claimed(8n)] }).failure).toBeNull()
		// Stopped before a spend, the same code stands through its notes' reads too, though no note stalls the batch.
		const before = { code: "SIGNER_UNTRUSTED", during: "preparing", offer: "none" } as const
		const waiting = run(
			{ type: "batch", attempts: [attempt] },
			{ type: "batch-settled", picks: [{ note: 7n, state: "bridged", record: record("mined"), claim: "waiting" }] },
			{ type: "failed", failure: before },
		)
		expect(bridgeReducer(waiting, { type: "picks", picks: [{ note: 7n, claim: "ready" }] }).failure).toEqual(before)
		// Any other claim stop goes once its notes read ready again.
		const reverted = { code: "CLAIM_REVERTED", during: "claiming", offer: "claim" } as const
		const other = bridgeReducer(batch, { type: "failed", failure: reverted })
		expect(bridgeReducer(other, { type: "picks", picks: [{ note: 7n, claim: "ready" }] }).failure).toBeNull()
	})

	test.each([
		["idle, preflight", S.idle, { type: "preflight" }, ["preparing", "preflight"]],
		["preflight, preflighted", () => run({ type: "preflight" }), { type: "preflighted", binding }, ["preparing", "ready"]],
		["ready, invalidate", S.ready, { type: "invalidate" }, ["preparing", "idle"]],
		["ready, submit", S.ready, { type: "submit", attempt }, ["preparing", "starting"]],
		["idle, submit (the driver preflights)", S.idle, { type: "submit", attempt }, ["preparing", "starting"]],
		["starting, preflight again", S.starting, { type: "preflight" }, ["preparing", "preflight"]],
		["starting, proving", S.starting, { type: "proving" }, ["preparing", "proving"]],
		["proving, proved", S.proving, { type: "proved" }, ["prepared", "sending"]],
		["sending, handoff", S.sending, { type: "handoff" }, ["submitted", "waiting"]],
		["sending, wallet declines", S.sending, { type: "declined" }, ["preparing", "idle"]],
		["submitted, wallet declines", S.submitted, { type: "declined" }, ["preparing", "idle"]],
		["submitted, mined record", S.submitted, { type: "record", record: record("mined") }, ["mined", "waiting"]],
		[
			"sending, reverted record",
			S.sending,
			{ type: "record", record: record({ error: "REVERTED" }) },
			[{ error: "REVERTED" }, "failed"],
		],
		["mined, claimable", S.mined, { type: "claimable" }, ["claimable", "ready"]],
		["submitted, claimable", S.submitted, { type: "claimable" }, ["claimable", "ready"]],
		[
			"sending, a record with an unnamed error",
			S.sending,
			{ type: "record", record: record({ error: "LOST" }) },
			[{ error: "UNKNOWN" }, "failed"],
		],
		["claimable, claiming", S.claimable, { type: "claiming" }, ["claiming", "sending"]],
		["claiming, wallet declines", S.claiming, { type: "claim-declined" }, ["claimable", "ready"]],
		["claiming, dropped", S.claiming, { type: "claim-pending", txHash: "0xaa" }, ["claiming", "pending"]],
		["claimable, reopened with its claim out", S.claimable, { type: "claim-pending", txHash: null }, ["claiming", "pending"]],
		["claiming, claimed", S.claiming, { type: "claimed" }, ["claimed", "done"]],
		["pending, claimed later", S.pending, { type: "claimed" }, ["claimed", "done"]],
		["proving, failed", S.proving, fail("PROVE_TIMEOUT", "prove-again", "preparing"), [{ error: "PROVE_TIMEOUT" }, "failed"]],
		[
			"failed (prove again), submit",
			() => bridgeReducer(S.sending(), fail("REVERTED", "prove-again")),
			{ type: "submit", attempt },
			["preparing", "starting"],
		],
		[
			"failed (prepare again), preflight",
			() => bridgeReducer(S.proving(), fail("CONTEXT_CHANGED", "prepare-again")),
			{ type: "preflight" },
			["preparing", "preflight"],
		],
		[
			"failed (claim), claiming",
			() => bridgeReducer(S.claiming(), fail("CLAIM_REVERTED", "claim", "claiming")),
			{ type: "claiming" },
			["claiming", "sending"],
		],
		["any, reset", S.claimed, { type: "reset" }, ["preparing", "idle"]],
	] as const)("%s", (_name, from, event, to) => {
		expect(where(bridgeReducer(from(), event as BridgeEvent))).toEqual(to)
	})

	test.each([
		["a second Submit", S.starting, { type: "submit", attempt: { ...attempt, seq: 2 } }],
		["Submit while proving", S.proving, { type: "submit", attempt }],
		["Submit while a Submit's preflight runs", () => bridgeReducer(S.starting(), { type: "preflight" }), { type: "submit", attempt }],
		[
			"Submit after a failure that offers none",
			() => bridgeReducer(S.sending(), fail("IN_FLIGHT", "none")),
			{ type: "submit", attempt },
		],
		[
			"a preflight after a failure that offers none",
			() => bridgeReducer(S.sending(), fail("CONSUMED_ELSEWHERE", "none")),
			{ type: "preflight" },
		],
		["a claim resend while pending", S.pending, { type: "claiming" }],
		["invalidate once Submit froze an attempt", S.starting, { type: "invalidate" }],
		["proving out of order", S.idle, { type: "proving" }],
		["a failure after claimed", S.claimed, fail("UNKNOWN", "none")],
		["a record after claimed", S.claimed, { type: "record", record: record("mined") }],
		["preflighted out of order", S.idle, { type: "preflighted", binding }],
		["invalidate during a Submit's preflight", () => bridgeReducer(S.starting(), { type: "preflight" }), { type: "invalidate" }],
		["invalidate on a reopened record", () => run({ type: "record", record: record("mined") }), { type: "invalidate" }],
		["Submit on a reopened record", () => run({ type: "record", record: record("mined") }), { type: "submit", attempt }],
		["proved out of order", S.idle, { type: "proved" }],
		["a re-proof outside sending", S.idle, { type: "reproving", code: "ASP_ROOT_STALE" }],
		["a handoff while claiming", S.claiming, { type: "handoff" }],
		["a hash before the handoff", S.sending, { type: "sent", txHash: `0x${"ab".repeat(32)}` }],
		["a decline while idle", S.idle, { type: "declined" }],
		["claimable before the send", S.sending, { type: "claimable" }],
		["a claim decline outside a claim", S.claimable, { type: "claim-declined" }],
		["a pending claim before claimable", S.mined, { type: "claim-pending", txHash: null }],
		["claimed before claiming", S.claimable, { type: "claimed" }],
	] as const)("ignores %s", (_name, from, event) => {
		const before = from()
		expect(bridgeReducer(before, event as BridgeEvent)).toBe(before)
	})

	test("keeps notices, newest last and bounded, without moving the step", () => {
		let m = S.sending()
		for (let i = 0; i < MAX_NOTICES + 3; i++) m = bridgeReducer(m, { type: "reproving", code: "ASP_ROOT_STALE" })
		m = bridgeReducer(m, { type: "refused", code: "SENDER_IS_OWNER" })
		expect(where(m)).toEqual(["prepared", "sending"])
		expect(m.notices).toHaveLength(MAX_NOTICES)
		expect(m.notices.at(-1)).toEqual({ kind: "refused", code: "SENDER_IS_OWNER" })
	})

	test("awaits the wallet only after the handoff and until it returns a hash", () => {
		const sent = bridgeReducer(S.submitted(), { type: "sent", txHash: `0x${"ab".repeat(32)}` })
		expect([S.sending(), S.submitted(), sent].map(awaitsWallet)).toEqual([false, true, false])
	})

	test("a reverted record's failure carries its hash only when it has one", () => {
		const l1TxHash = `0x${"cd".repeat(32)}` as const
		const failed = (r: BridgeRecordView) => bridgeReducer(S.sending(), { type: "record", record: r }).failure
		const reverted = { code: "REVERTED", during: "submitted", offer: "prove-again" }
		expect(failed({ ...record({ error: "REVERTED" }), l1TxHash })).toStrictEqual({ ...reverted, l1TxHash })
		expect(failed(record({ error: "REVERTED" }))).toStrictEqual(reverted)
	})
})

// Fails if Open or Claim together on a listed bridge returns to a screen holding its id under another receipt, as
// after a reorganisation replaced the bridge the screen was opened on.
test("the screen holds a listed bridge only under the row's receipt", () => {
	const message = (n: string) => ({ l1TxHash: `0x${n.repeat(32)}`, messageKey: `0x${n.repeat(32)}` }) as BridgeRecordView["receipt"]
	const row = (n: string) => ({ id: "r1", receipt: message(n) })
	const record = { id: "r1", nullifier: 9n, recipient, amount: 5n, step: "mined", receipt: message("a1") } as BridgeRecordView
	const single: BridgeMachine = { ...initialBridge, record }
	const batch = { ...initialBridge, batch: { picks: [{ note: 1n, amount: 5n, state: "bridged", record }] } } as unknown as BridgeMachine
	expect([showsBridge(single, row("a1")), showsBridge(single, row("a2")), showsBridge(batch, row("a2"))]).toEqual([true, false, false])
	expect([holdsBridges(batch, [row("a1")]), holdsBridges(batch, [row("a2")])]).toEqual([true, false])
})

// Fails if Open returns to a batch screen whose pick of the listed bridge does not prove it, as an uncertain outcome
// carrying the verified record the adapter read after it leaves the pick unconfirmed, hiding that it has bridged.
test("Open returns to a batch pick of the listed bridge only once the pick proves it, bridged or claimed", () => {
	const message = (n: string) => ({ l1TxHash: `0x${n.repeat(32)}`, messageKey: `0x${n.repeat(32)}` }) as BridgeRecordView["receipt"]
	const record = { id: "r1", nullifier: 9n, recipient, amount: 5n, step: "mined", receipt: message("a1") } as BridgeRecordView
	const at = (state: string) =>
		({ ...initialBridge, batch: { picks: [{ note: 1n, amount: 5n, state, record }] } }) as unknown as BridgeMachine
	const states = ["unconfirmed", "open", "closed", "bridged", "claimed"]
	expect(states.map((s) => showsBridge(at(s), { id: "r1", receipt: message("a1") }))).toEqual([false, false, false, true, true])
})
