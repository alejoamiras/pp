import { describe, expect, test } from "vitest"
import { UI_CODES } from "./errors"
import type { AztecAddress, BridgeRecordView } from "./stack-types"
import {
	awaitsWallet,
	type BatchRun,
	type BridgeEvent,
	type BridgeMachine,
	bridgeReducer,
	type Failure,
	holdsBridges,
	initialBridge,
	MAX_NOTICES,
	offerFor,
	type PickPatch,
	type PlainStep,
	RESUBMITS,
	showsBridge,
	verifiedOf,
} from "./bridge-machine"
import type { Attempt } from "./ports"
import { screenMode } from "./screen"
import type { SignerVerdict } from "./signer-verdict"

const VERDICT: SignerVerdict = { kind: "untrusted", code: "SIGNER_UNTRUSTED" }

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

	// Fails if a reading that places a pick at the state it already holds keeps what an earlier reading said: a record the
	// journal no longer holds would stay on its row, and its Send again repeat it.
	test("a placement says all of a pick, at the state it already holds too, and keeps the amount it was picked for", () => {
		const m = run(
			{ type: "batch", attempts: [attempt] },
			{
				type: "batch-settled",
				picks: [
					{ note: 7n, state: "unconfirmed", code: "UNCERTAIN", record: record("submitted"), l1TxHash: `0x${"cd".repeat(32)}` },
				],
			},
		)
		const read = bridgeReducer(m, { type: "picks", picks: [{ note: 7n, state: "unconfirmed", code: "UNCERTAIN" }] })
		expect(read.batch?.picks).toEqual([{ note: 7n, amount: attempt.amount, state: "unconfirmed", code: "UNCERTAIN" }])
		const claiming = bridgeReducer(read, { type: "picks", picks: [{ note: 7n, claim: "sending" }] })
		expect(claiming.batch?.picks[0]).toMatchObject({ state: "unconfirmed", code: "UNCERTAIN", claim: "sending" })
	})

	// Fails if a stop the signer gave keeps a claim or a send from going again once a check passes, by an offer of none
	// or a stop that outlives its notes' reads: the page's verdict alone withholds them, on screen, while it stands.
	test("a claim or a spend the signer stopped keeps its own offer, and its stop goes as any other's", () => {
		expect([offerFor("SIGNER_UNTRUSTED", "preparing"), offerFor("SIGNER_UNTRUSTED", "claiming")]).toEqual(["prove-again", "claim"])
		const untrusted = { code: "SIGNER_UNTRUSTED", during: "claiming", offer: "claim" } as const
		const single = bridgeReducer(S.claiming(), { type: "failed", failure: untrusted })
		expect(screenMode(single, null, false, VERDICT).actions).toEqual([])
		expect(screenMode(single, null, false, null).actions).toEqual(["claim"])
		const batch = run(
			{ type: "batch", attempts: [attempt] },
			{ type: "batch-settled", picks: [{ note: 7n, state: "bridged", record: record("claimable"), claim: "ready" }] },
			{ type: "failed", failure: untrusted },
		)
		const read = bridgeReducer(batch, { type: "picks", picks: [{ note: 7n, claim: "ready" }] })
		expect([read.failure, read.phase]).toEqual([null, "idle"])
		expect(screenMode(read, null, false, VERDICT).actions).toEqual([])
		expect(screenMode(read, null, false, null).actions).toEqual(["claim"])
		// With two notes, the one still ready stays withheld under the verdict once the other reads claimed, comes back
		// after a pass, and nothing is left to offer once both read claimed.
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
		expect([screenMode(half, null, false, VERDICT).actions, screenMode(half, null, false, null).actions]).toEqual([[], ["claim"]])
		const both = bridgeReducer(half, { type: "picks", picks: [claimed(8n)] })
		expect([both.failure, screenMode(both, null, false, null).actions]).toEqual([null, []])
		// Stopped before a spend, the same code goes with its notes' reads too.
		const before = { code: "SIGNER_UNTRUSTED", during: "preparing", offer: "prove-again" } as const
		const waiting = run(
			{ type: "batch", attempts: [attempt] },
			{ type: "batch-settled", picks: [{ note: 7n, state: "bridged", record: record("mined"), claim: "waiting" }] },
			{ type: "failed", failure: before },
		)
		expect(bridgeReducer(waiting, { type: "picks", picks: [{ note: 7n, claim: "ready" }] }).failure).toBeNull()
		// As any other claim stop does.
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
		["a pending claim before the send is out", S.sending, { type: "claim-pending", txHash: null }],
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

	// Fails if a hashless error record keeps the hash of the record it replaces, on the screen or on its stop, as a
	// reopened bridge would then name a transaction that is not its own.
	test("a reverted record's failure carries its hash only when it has one, never the replaced record's", () => {
		const l1TxHash = `0x${"cd".repeat(32)}` as const
		const failed = (r: BridgeRecordView) => bridgeReducer(S.sending(), { type: "record", record: r }).failure
		const reverted = { code: "REVERTED", during: "submitted", offer: "prove-again" }
		expect(failed({ ...record({ error: "REVERTED" }), l1TxHash })).toStrictEqual({ ...reverted, l1TxHash })
		expect(failed(record({ error: "REVERTED" }))).toStrictEqual(reverted)
		// A hashless record that replaces a hashed one on screen keeps none of its hash.
		const hashed = bridgeReducer(S.sending(), { type: "record", record: { ...record({ error: "REVERTED" }), l1TxHash } })
		const replaced = bridgeReducer(hashed, { type: "record", record: record({ error: "MINED_UNREAD" }) })
		expect([replaced.l1TxHash, replaced.failure?.l1TxHash]).toEqual([null, undefined])
		// A hashless submitted record replacing a hashed one: its hash goes, and the screen waits on the wallet again.
		const sent = bridgeReducer(S.sending(), { type: "record", record: { ...record("submitted"), l1TxHash } })
		const hashless = bridgeReducer(sent, { type: "record", record: record("submitted") })
		expect([sent.l1TxHash, awaitsWallet(sent), hashless.l1TxHash, awaitsWallet(hashless)]).toEqual([l1TxHash, false, null, true])
		const mined = bridgeReducer(S.sending(), { type: "record", record: { ...record("mined"), l1TxHash } })
		const reverts = bridgeReducer(mined, { type: "record", record: record({ error: "REVERTED" }) })
		expect([mined.l1TxHash, reverts.l1TxHash, reverts.failure]).toStrictEqual([l1TxHash, null, reverted])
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

// Fails if any stop past the Ethereum handoff offers a send of its own accord (Prove again, Start again, a switch to
// send from, or Send again), or leaves a verified bridge with no path but a send: a send may be out or landed there.
// Only the handoff's own stage keeps the two sends its outcome means: Send again for an unconfirmed send, with its
// warning, and Prove again for a reverted one, whose note is free.
test("no stop after the handoff offers a send, but an unconfirmed or reverted send's own; a verified bridge offers Check again", () => {
	const AFTER: readonly PlainStep[] = ["submitted", "mined", "claimable", "claiming", "claimed"]
	const sends = (o: string) => RESUBMITS.has(o as never) || o === "prepare-again"
	const rows = UI_CODES.flatMap((code) => AFTER.map((during) => ({ code, during, offer: offerFor(code, during) })))
	const own = (r: (typeof rows)[number]) =>
		r.during === "submitted" &&
		((r.code === "UNCERTAIN" && r.offer === "send-again") || (r.code === "REVERTED" && r.offer === "prove-again"))
	expect(rows.filter((r) => sends(r.offer) && !own(r))).toEqual([])
	expect(rows.filter((r) => (r.during === "mined" || r.during === "claimable") && r.offer !== "check")).toEqual([])
	expect(rows.filter((r) => r.during === "claiming" && r.offer !== "claim")).toEqual([])
	expect(rows.filter((r) => r.during === "claimed" && r.offer !== "none")).toEqual([])
	expect([offerFor("UNCERTAIN", "submitted"), offerFor("REVERTED", "submitted"), offerFor("RPC_FAILED", "submitted")]).toEqual([
		"send-again",
		"prove-again",
		"check",
	])
	// Before the handoff nothing can be out: an unlisted code proves again, as before.
	expect([offerFor("RPC_FAILED", "preparing"), offerFor("RPC_FAILED", "prepared")]).toEqual(["prove-again", "prove-again"])
})

// Fails if Open returns to a single screen that stopped (a failed claim wait, offering only a read) instead of resuming
// the listed bridge, or to one showing an error record of an earlier attempt under the note's id.
// Fails if a note's bridge counts as verified on screen when the screen holds only an error record of it, another
// note's bridge, or an unconfirmed pick; or does not count when a batch pick proves it.
test("the screen holds a note's bridge verified only as a record with no error, or a batch pick that proves it", () => {
	const reverted = bridgeReducer(S.submitted(), { type: "record", record: record({ error: "REVERTED" }) })
	const pick = (state: "bridged" | "unconfirmed") => ({ note: 7n, amount: 5n, state, record: record("mined") }) as const
	const batch = (state: "bridged" | "unconfirmed"): BridgeMachine => ({
		...initialBridge,
		batch: { picks: [pick(state)], recipient, proved: 1, of: 1, l1TxHash: null, running: false },
	})
	expect([
		verifiedOf(S.mined(), "r")?.step,
		verifiedOf(S.mined(), "other"),
		verifiedOf(reverted, "r"),
		verifiedOf(batch("bridged"), "r")?.step,
		verifiedOf(batch("unconfirmed"), "r"),
	]).toEqual(["mined", null, null, "mined", null])
})

// Fails if a Send the rest press moves a pick its screen no longer shows open or one beside a run, names a pick it did
// not move, keeps the stop of the run before it, or leaves the batch reading as that run: a press that placed holds
// proved and sent nothing, as a run's start clears the stop before it, save one saying a transaction went through that
// a pick still holds.
test("a Send the rest press moves only picks still open, names the first it moves, and reads as stopped before its proofs", () => {
	const batch: BatchRun = {
		picks: [
			{ note: 1n, amount: 5n, state: "bridged", record: record("mined"), claim: "waiting" },
			{ note: 2n, amount: 5n, state: "open", code: "WALLET_REJECTED" },
		],
		recipient,
		proved: 2,
		of: 2,
		l1TxHash: null,
		running: false,
	}
	const at = (failure: Failure | null, b: Partial<BatchRun> = {}): BridgeMachine => ({
		...initialBridge,
		...(failure ? { phase: "failed", failure } : {}),
		batch: { ...batch, ...b },
	})
	const stop = (code: "RPC_FAILED" | "MINED_UNREAD") => ({ code, during: "preparing", offer: "check" }) as Failure
	const patches: PickPatch[] = [
		{ note: 1n, state: "unconfirmed", code: "MINED_UNREAD" },
		{ note: 2n, state: "closed", code: "CONSUMED_ELSEWHERE" },
	]
	const press = (s: BridgeMachine, picks = patches) => bridgeReducer(s, { type: "picks", picks, pressed: true })
	const idle = at(null)
	const running = at(null, { running: true })
	expect([press(idle, patches.slice(0, 1)), press(running)]).toEqual([idle, running])
	const read = press(at(stop("RPC_FAILED")))
	expect([read.failure, read.batch?.picks.map((p) => p.state), read.batch?.proved, read.notices]).toEqual([
		null,
		["bridged", "closed"],
		0,
		[{ kind: "refused", code: "CONSUMED_ELSEWHERE" }],
	])
	const unsure = { note: 3n, amount: 5n, state: "unconfirmed", code: "UNCERTAIN" } as const
	expect(press(at(stop("MINED_UNREAD"), { picks: [...batch.picks, unsure] })).failure?.code).toBe("MINED_UNREAD")
})

test("Open returns to a single screen only while it shows the listed bridge alive, or stopped at its claim", () => {
	const listed = { id: "r", receipt: undefined }
	const follow = { code: "RPC_FAILED", during: "mined", offer: "check" } as const
	const claimFailed = { code: "CLAIM_REVERTED", during: "claiming", offer: "claim" } as const
	const shows = {
		mined: S.mined(),
		claimable: S.claimable(),
		pending: S.pending(),
		"its claim stopped": bridgeReducer(S.claiming(), { type: "failed", failure: claimFailed }),
		"its wait stopped": bridgeReducer(S.mined(), { type: "failed", failure: follow }),
		"an earlier attempt reverted": bridgeReducer(S.submitted(), { type: "record", record: record({ error: "REVERTED" }) }),
		"its Prove again checking": bridgeReducer(bridgeReducer(S.submitted(), { type: "record", record: record({ error: "REVERTED" }) }), {
			type: "preflight",
		}),
	}
	expect(Object.fromEntries(Object.entries(shows).map(([k, m]) => [k, showsBridge(m, listed)]))).toEqual({
		mined: true,
		claimable: true,
		pending: true,
		"its claim stopped": true,
		"its wait stopped": false,
		"an earlier attempt reverted": false,
		"its Prove again checking": false,
	})
})

test("a preflight starts at the recipient check, even after one that reached the proving files", () => {
	const loading = run({ type: "preflight" }, { type: "warming" })
	expect([loading.phase, loading.warming]).toEqual(["preflight", true])
	const again = bridgeReducer(bridgeReducer(loading, { type: "invalidate" }), { type: "preflight" })
	expect([again.phase, again.warming]).toEqual(["preflight", false])
	const ends: BridgeEvent[] = [
		{ type: "preflighted", binding },
		{ type: "invalidate" },
		{ type: "failed", failure: { code: "NOT_SENT", during: "preparing", offer: offerFor("NOT_SENT", "preparing") } },
	]
	expect(ends.map((e) => bridgeReducer(loading, e)).map((m) => [m.phase, m.warming])).toEqual([
		["ready", false],
		["idle", false],
		["failed", false],
	])
})

/**
 * Every event against every single-screen state: the states each one moves, with why it leaves the rest as they are.
 * Fails if an event lands where it must not (a second Submit, a claim beside one out), or is dropped where the screen
 * waits on it: a claim pending reported to a screen still waiting on its message.
 */
describe("the single screen's events, in every state", () => {
	const failedAt = (during: PlainStep, code: Failure["code"]) => (m: BridgeMachine) =>
		bridgeReducer(m, { type: "failed", failure: { code, during, offer: offerFor(code, during) } })
	const STATES = {
		idle: S.idle(),
		preflight: run({ type: "preflight" }),
		ready: S.ready(),
		starting: S.starting(),
		proving: S.proving(),
		sending: S.sending(),
		submitted: S.submitted(),
		mined: S.mined(),
		claimable: S.claimable(),
		claiming: S.claiming(),
		pending: S.pending(),
		claimed: S.claimed(),
		"failed preparing": failedAt("preparing", "RPC_FAILED")(S.starting()),
		"failed unconfirmed": failedAt("submitted", "UNCERTAIN")(S.submitted()),
		"failed reverted": failedAt("submitted", "REVERTED")(S.submitted()),
		"failed waiting": failedAt("mined", "RPC_FAILED")(S.mined()),
		"failed claiming": failedAt("claiming", "CLAIM_REVERTED")(S.claiming()),
	} satisfies Record<string, BridgeMachine>
	type State = keyof typeof STATES
	const ALL = Object.keys(STATES) as State[]
	const but = (...not: State[]) => ALL.filter((s) => !not.includes(s))
	const RETRIES: State[] = ["failed preparing", "failed unconfirmed", "failed reverted"]
	const pick = { note: 7n, amount: 1n, state: "bridged", record: record("claimable"), claim: "ready" } as const
	const EVENTS: Record<BridgeEvent["type"], { event: BridgeEvent; moves: readonly State[]; rest: string }> = {
		preflight: {
			event: { type: "preflight" },
			moves: ["idle", "ready", "starting", ...RETRIES],
			rest: "a check only before a send, or from a stop that may send again",
		},
		warming: { event: { type: "warming" }, moves: ["preflight"], rest: "only the check under way loads the proving files" },
		preflighted: { event: { type: "preflighted", binding }, moves: ["preflight"], rest: "only the check under way takes its answer" },
		invalidate: { event: { type: "invalidate" }, moves: ["idle", "preflight", "ready"], rest: "a binding drops only before Submit" },
		refused: { event: { type: "refused", code: "TX_BUSY" }, moves: ALL, rest: "a notice, in every state" },
		submit: {
			event: { type: "submit", attempt },
			moves: ["idle", "preflight", "ready", ...RETRIES],
			rest: "one attempt at a time; past the handoff only a stop that may send again",
		},
		proving: { event: { type: "proving" }, moves: ["starting"], rest: "only a started attempt proves" },
		proved: { event: { type: "proved" }, moves: ["proving"], rest: "only a proof under way ends" },
		reproving: {
			event: { type: "reproving", code: "STALE_ROOT" as never },
			moves: ["sending"],
			rest: "only a send not yet handed off proves again",
		},
		handoff: { event: { type: "handoff" }, moves: ["sending"], rest: "only a send not yet handed off is handed off" },
		sent: {
			event: { type: "sent", txHash: `0x${"ab".repeat(32)}` },
			moves: ["submitted"],
			rest: "a hash only for the send handed off",
		},
		declined: { event: { type: "declined" }, moves: ["sending", "submitted"], rest: "only a send the wallet holds can be declined" },
		record: { event: { type: "record", record: record("mined") }, moves: but("claimed"), rest: "a claimed bridge never moves back" },
		claimable: {
			event: { type: "claimable" },
			moves: ["submitted", "mined"],
			rest: "only a wait under way turns claimable; past it a claim is out, done or stopped",
		},
		claiming: {
			event: { type: "claiming" },
			moves: ["claimable", "failed claiming"],
			rest: "a claim starts only from Claim, or Claim again",
		},
		"claim-declined": { event: { type: "claim-declined" }, moves: ["claiming"], rest: "only a claim with the wallet can be declined" },
		"claim-pending": {
			event: { type: "claim-pending", txHash: "0xdd" },
			moves: ["claiming", "claimable", "submitted", "mined"],
			rest: "a claim out shows pending wherever its message is awaited or claimed; one already pending, done or stopped stays",
		},
		claimed: { event: { type: "claimed" }, moves: ["claiming", "pending"], rest: "only a claim out lands" },
		failed: { event: fail("RPC_FAILED", "prove-again", "preparing"), moves: but("claimed"), rest: "a claimed bridge never fails" },
		reset: { event: { type: "reset" }, moves: but("idle"), rest: "a fresh screen is already reset" },
		batch: { event: { type: "batch", attempts: [attempt] }, moves: ["idle", "preflight", "ready", ...RETRIES], rest: "as Submit" },
		"read-back": { event: { type: "read-back", recipient, picks: [pick] }, moves: ["idle"], rest: "only onto a fresh screen" },
		"batch-proved": { event: { type: "batch-proved" }, moves: [], rest: "no batch on a single screen" },
		"batch-settled": { event: { type: "batch-settled", picks: [] }, moves: [], rest: "no batch on a single screen" },
		picks: { event: { type: "picks", picks: [] }, moves: [], rest: "no batch on a single screen" },
	}
	test.each(Object.entries(EVENTS))("%s moves only the states it names", (_type, { event, moves }) => {
		const moved = ALL.filter((s) => bridgeReducer(STATES[s], event) !== STATES[s])
		expect(moved).toEqual(ALL.filter((s) => moves.includes(s)))
	})
	test("a claim pending reported to a screen waiting on its message shows pending with its hash", () => {
		for (const s of [STATES.mined, STATES.submitted]) {
			const m = bridgeReducer(s, { type: "claim-pending", txHash: "0xdd" })
			expect([m.step, m.phase, m.claimTx]).toEqual(["claiming", "pending", "0xdd"])
		}
	})
})

describe("a build that refuses the claim", () => {
	const READS: readonly string[] = ["check", "switch-chain", "start-again"]
	// Fails if, where the build refuses the claim, the form, a stop, a sent bridge or a batch offers anything but a read:
	// every action that is not listed as one counts as a send, a new one included, so the screen closes it unnamed.
	test("leaves every screen its reads alone, across screens that together offer every action", () => {
		const offers = ["prove-again", "send-again", "prepare-again", "claim", "switch-chain", "switch-account", "check", "none"] as const
		const stops = offers.flatMap((offer) =>
			(["preparing", "prepared", "claiming"] as const).map((during) =>
				bridgeReducer(S.starting(), fail("RPC_FAILED", offer, during)),
			),
		)
		const batch = run(
			{ type: "batch", attempts: [attempt, { ...attempt, seq: 2, note: 8n }, { ...attempt, seq: 3, note: 9n }] },
			{
				type: "batch-settled",
				picks: [
					{ note: 7n, state: "bridged", record: record("claimable"), claim: "ready" },
					{ note: 8n, state: "unconfirmed", code: "UNCERTAIN" },
					{ note: 9n, state: "open" },
				],
			},
		)
		const screens = [S.idle(), S.claimable(), ...stops, batch]
		const offered = new Set(screens.flatMap((m) => screenMode(m, null, false, null).actions))
		expect([...offered].sort()).toEqual(
			[
				"submit",
				"check",
				"send-again",
				"prove-again",
				"try-again",
				"switch-chain",
				"start-again",
				"claim",
				"send-rest",
				"retry",
			].sort(),
		)
		for (const m of screens) {
			const all = screenMode(m, null, false, null).actions
			expect(screenMode(m, null, false, null, true).actions).toEqual(all.filter((a) => READS.includes(a)))
		}
	})
})
