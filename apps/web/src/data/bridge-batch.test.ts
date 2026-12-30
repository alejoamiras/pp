import type { Address, Hash } from "viem"
import type { Refusal } from "./actions"
import { describe, expect, type MockInstance, test, vi } from "vitest"
import { claimSet, groupBridges } from "./bridge-group"
import { createBridgeDriver, createOutstanding, type LiveContext, READY_TOGETHER_MS } from "./bridge-driver"
import { type BatchPick, type BatchRun, type BridgeEvent, type BridgeMachine, bridgeReducer, initialBridge } from "./bridge-machine"
import { openOwnerSession } from "./chain"
import { BridgeFailure, messageOf, type UiCode } from "./errors"
import { createControl } from "./fixtures/control"
import { fixtureL1, selectedAccount } from "./fixtures/l1"
import { ACCOUNTS, L1_BLOCK_SECONDS, LABELS } from "./fixtures/seed"
import { fixtureSessions, nullifierOf } from "./fixtures/session"
import { createWorld, type KeyValue } from "./fixtures/world"
import { batchStage, pickActions, stoppedBeforeProof } from "./model"
import type { Attempt, BatchPort, L1TxState, Sent } from "./ports"
import { holdsOf, type PoolState, readPool } from "./reconcile"
import { screenMode } from "./screen"
import { createSendLock } from "./send-lock"
import type { BridgeRecordView, PoolNoteView } from "./stack-types"

const USDC = 1_000_000n
/** A receipt naming message `n`, for a pick whose bridge a later read replaces. */
const message = (n: string) => ({ l1TxHash: `0x${n.repeat(32)}`, messageKey: `0x${n.repeat(32)}` }) as BridgeRecordView["receipt"]
/** The seeded approved note, and three more, so one bridge can take four. */
const [A, B, C, D, E] = [0x1001n, 0x2001n, 0x2002n, 0x2003n, 0x2004n]
const EXTRA = [
	{ commitment: B, value: 60n * USDC },
	{ commitment: C, value: 40n * USDC },
	{ commitment: D, value: 30n * USDC },
]

function memoryStore(): KeyValue {
	const m = new Map<string, string>()
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }
}

/** One page load over a shared store: the world with four approved notes, the owner's session and one driver. */
/** `deployment`: what the page's deployment adds to the world's, such as claims that publish an S1. */
async function page(store: KeyValue = memoryStore(), deployment: { claimS1?: true } = {}) {
	const world = createWorld({ chainId: 31337, storage: store })
	if (!world.s.notes.some((n) => n.commitment === B))
		world.update((s) => void s.notes.push(...EXTRA.map((n) => ({ ...n, label: LABELS.bridgeable, status: "approved" as const }))))
	const l1 = fixtureL1(world)
	const control = createControl(world, { remoteDisconnect: () => {} })
	control.selectL1Account("owner")
	const opened = await openOwnerSession({
		l1,
		sessions: fixtureSessions(world, l1.provider),
		chainId: 31337,
		selected: () => ({ account: selectedAccount(world), chainId: world.s.walletChain }),
		current: () => true,
	})
	if (!opened.ok) throw new Error(opened.code)
	control.selectL1Account("sender")
	/** A sender the fixture wallet cannot select, standing in for its selection once set. */
	let switched: Address | null = null
	const ctx = (): LiveContext => ({
		owner: ACCOUNTS.owner,
		account: switched ?? ACCOUNTS[world.s.selected],
		selected: switched ?? ACCOUNTS[world.s.selected],
		demo: false,
		chainId: world.s.walletChain,
		deployment: world.deployment.id,
		epoch: 1,
		aztecAccounts: [ACCOUNTS.aztec],
	})
	const session = opened.session
	const outstanding = createOutstanding(createSendLock())
	let claimRefused: Refusal | null = null
	const deps = {
		outstanding,
		session,
		deployment: { ...world.deployment, ...deployment },
		timer: world.timer,
		frame: async () => {},
		context: ctx,
		claimRefusal: () => claimRefused,
		sendRefusal: () => null,
	}
	const driver = createBridgeDriver(deps)
	let m: BridgeMachine = initialBridge
	const events: BridgeEvent[] = []
	const dispatch = (e: BridgeEvent) => {
		events.push(e)
		m = bridgeReducer(m, e)
	}
	const signal = new AbortController().signal
	return {
		world,
		control,
		session,
		batchPort: session.batch as BatchPort,
		driver,
		/** The driver a sign-out and back without a reload gives: the same page's `Outstanding`, a new session's state. */
		again: () => createBridgeDriver(deps),
		outstanding,
		dispatch,
		events,
		signal,
		machine: () => m,
		picks: (): readonly BatchPick[] => m.batch?.picks ?? [],
		bridge: (amount: bigint) => driver.submitBatch({ amount, recipient: ACCOUNTS.aztec }, dispatch, signal),
		switchSender: (account: Address) => {
			switched = account
		},
		/** What the page answers for the claim on a build that refuses it, whatever the grant. */
		refuseClaim: (why: Refusal) => {
			claimRefused = why
		},
		/** The world's journal and chain records, copied. */
		bridges: () => world.s.bridges.map((b) => ({ ...b })),
	}
}

type Page = Awaited<ReturnType<typeof page>>

/** Each proof takes `blocks` of the world's 12-second blocks. */
function slowProofs(p: Page, blocks: number, order: string[] = []) {
	const prove = p.session.prove.bind(p.session)
	return vi.spyOn(p.session, "prove").mockImplementation(async (a: Attempt) => {
		order.push("prove")
		p.control.advance(blocks)
		return prove(a)
	})
}

const shown = (picks: readonly BatchPick[]) => picks.map((x) => [x.note, x.amount, x.state])

/** A bridge `follow` waited on until its picks are ready to claim. */
async function followed(p: Page) {
	const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
	p.control.advance(6)
	await following
}

/** A copied batch: A bridged and ready to claim, B and D open. */
async function copiedAndReady(): Promise<Page> {
	const p = await page()
	p.control.failNext("send", "COPIED")
	await p.bridge(185n * USDC)
	await followed(p)
	return p
}

/** `note` bridged and mined by another device: spent, on chain for `recover`, in no journal of this one. */
function bridgedElsewhere(p: Page, note: bigint, amount: bigint): void {
	p.world.update((s) => {
		const n = s.notes.find((x) => x.commitment === note)
		if (!n) throw new Error(`no note ${note}`)
		n.status = "spent"
		const nullifier = nullifierOf(note)
		s.bridges.push({
			id: `fx-${nullifier.toString(16)}`,
			owner: ACCOUNTS.owner,
			note,
			nullifier,
			recipient: ACCOUNTS.aztec,
			label: n.label,
			amount,
			l1TxHash: `0x${"ee".repeat(32)}`,
			state: "mined",
			minedAtAztecBlock: p.world.aztecBlock(),
			forgotten: true,
		})
	})
}

/** `notes` spent outside any bridge: no record of them, nothing for `recover`. */
function spentElsewhere(p: Page, ...notes: bigint[]): void {
	p.world.update((s) => {
		for (const n of s.notes) if (notes.includes(n.commitment)) n.status = "spent"
	})
}

/** The record ids whose claim wait has resolved, in order; `stuck`'s never does. */
function watchWaits(p: Page, stuck?: string): string[] {
	const resolved: string[] = []
	const wait = p.session.waitClaimable.bind(p.session)
	vi.spyOn(p.session, "waitClaimable").mockImplementation(async (record, signal) => {
		if (record.id === stuck) return new Promise<void>(() => {})
		await wait(record, signal)
		resolved.push(record.id)
	})
	return resolved
}

/** Lets every dispatch already due land. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("a bridge of several notes", () => {
	test("proves three notes past 60 s in all without timing out, and sends them in one transaction", async () => {
		const p = await page()
		slowProofs(p, 3)
		const records = await p.bridge(200n * USDC)
		expect(p.machine().failure).toBeNull()
		expect(p.machine().batch).toMatchObject({ proved: 3, of: 3, running: false })
		expect(shown(p.picks())).toEqual([
			[A, 100n * USDC, "bridged"],
			[B, 60n * USDC, "bridged"],
			[C, 40n * USDC, "bridged"],
		])
		expect(records).toHaveLength(3)
		expect(p.control.state().sent.l1).toBe(1)
		expect(new Set(p.bridges().map((b) => b.l1TxHash))).toEqual(new Set([p.machine().batch?.l1TxHash]))
	})

	test("runs an 8.4-minute-old preflight again after the last proof, straight through the session", async () => {
		const p = await page()
		await p.driver.preflight(ACCOUNTS.aztec, p.dispatch, p.signal)
		p.control.advance(42)
		const order: string[] = []
		slowProofs(p, 3, order)
		const preflight = p.session.preflight.bind(p.session)
		vi.spyOn(p.session, "preflight").mockImplementation(async (r, e) => {
			order.push("preflight")
			return preflight(r, e)
		})
		const send = p.batchPort.submit.bind(p.batchPort)
		vi.spyOn(p.batchPort, "submit").mockImplementation(async (ps, as, on) => {
			order.push("send")
			return send(ps, as, on)
		})
		await p.bridge(200n * USDC)
		expect(order).toEqual(["prove", "prove", "prove", "preflight", "send"])
		const run = p.events.slice(p.events.findIndex((e) => e.type === "batch"))
		expect(run.filter((e) => e.type === "preflight" || e.type === "preflighted")).toEqual([])
		expect(p.picks().map((x) => x.state)).toEqual(["bridged", "bridged", "bridged"])
	})

	// Fails if a batch run stopped during its renewed preflight still writes that binding over a newer check's.
	test("a batch run stopped during its renewed preflight leaves the newer check's binding", async () => {
		const p = await page()
		await p.driver.preflight(ACCOUNTS.aztec, p.dispatch, p.signal)
		p.control.advance(42)
		const proofs = slowProofs(p, 3)
		const answer = p.session.preflight.bind(p.session)
		let renewing = false
		let renewed = () => {}
		const preflight = vi.spyOn(p.session, "preflight").mockImplementationOnce((r, e) => {
			renewing = true
			return new Promise<void>((done) => (renewed = () => void answer(r, e).then(done)))
		})
		const stop = new AbortController()
		const run = p.driver.submitBatch({ amount: 200n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, stop.signal)
		await vi.waitFor(() => expect(renewing).toBe(true))
		stop.abort()
		p.control.advance(1)
		await p.driver.preflight(ACCOUNTS.aztec, p.dispatch, p.signal)
		renewed()
		await run
		proofs.mockRestore()
		// The newer check, a block younger, still binds a run at its end: the renewal's would not.
		p.control.advance(45)
		preflight.mockClear()
		await p.bridge(200n * USDC)
		expect([preflight.mock.calls.length, p.picks().map((x) => x.state)]).toEqual([0, ["bridged", "bridged", "bridged"]])
	})

	test("a hashless attempt read back after a reload keeps its note out of the figure and the selection", async () => {
		const store = memoryStore()
		const first = await page(store)
		const [note] = await first.session.notes()
		first.control.hangNext("send")
		void first.driver.submit(
			{ note: note as PoolNoteView, amount: 100n * USDC, recipient: ACCOUNTS.aztec },
			first.dispatch,
			first.signal,
		)
		await vi.waitFor(() => expect(first.bridges()).toMatchObject([{ state: "pending" }]))

		const second = await page(store)
		const held = holdsOf(await readPool(second.session, [ACCOUNTS.aztec]))
		second.driver.hold(held.inFlight, held.unsettled)
		const figure = await second.driver.bridgeable()
		expect(figure.max).toBe(130n * USDC)
		expect(figure.left).toContainEqual({ note: A, why: "busy" })
		await second.bridge(130n * USDC)
		expect(second.picks().map((x) => x.note)).toEqual([B, C, D])
		expect(second.bridges().find((b) => b.note === A)).toMatchObject({ state: "pending" })
	})

	// Fails if a batch takes a note whose open record no hold of this driver names yet, as before a reload's first
	// reading lands: the run reads each pick's earlier record before any proof, as a one-note Submit does.
	test("a batch run that would take a note with an open journal record settles before any proof, that pick as its record says", async () => {
		const store = memoryStore()
		const first = await page(store)
		const [note] = await first.session.notes()
		first.control.hangNext("send")
		void first.driver.submit(
			{ note: note as PoolNoteView, amount: 100n * USDC, recipient: ACCOUNTS.aztec },
			first.dispatch,
			first.signal,
		)
		await vi.waitFor(() => expect(first.bridges()).toMatchObject([{ state: "pending" }]))

		const second = await page(store)
		const prove = vi.spyOn(second.session, "prove")
		await second.bridge(230n * USDC)
		expect(prove).not.toHaveBeenCalled()
		expect(second.picks().map((x) => [x.note, x.state, x.code])).toEqual([
			[A, "unconfirmed", "UNCERTAIN"],
			[B, "open", undefined],
			[C, "open", undefined],
			[D, "open", undefined],
		])
		expect([second.machine().failure, second.bridges()]).toMatchObject([null, [{ note: A, state: "pending" }]])
	})

	// Fails if a batch takes a note whose bridge a reading lists while still showing the note approved, as a lagging pool
	// does: the run settles on that bridge before any proof, and Send the rest takes the others.
	test("a listed bridge whose note still reads approved stops the batch at that pick, bridged, and Send the rest takes the others", async () => {
		const p = await page()
		const nullifier = nullifierOf(A)
		p.world.update((s) => {
			s.bridges.push({
				id: `fx-${nullifier.toString(16)}`,
				owner: ACCOUNTS.owner,
				note: A,
				nullifier,
				recipient: ACCOUNTS.aztec,
				label: LABELS.bridgeable,
				amount: 100n * USDC,
				l1TxHash: `0x${"ee".repeat(32)}`,
				state: "mined",
				minedAtAztecBlock: 0,
			})
		})
		const held = holdsOf(await readPool(p.session, [ACCOUNTS.aztec]))
		p.driver.hold(held.inFlight, held.unsettled)
		const prove = vi.spyOn(p.session, "prove")
		await p.bridge(230n * USDC)
		expect([prove.mock.calls.length, p.picks().map((x) => x.state)]).toEqual([0, ["bridged", "open", "open", "open"]])
		// That pick takes its listed record, as Check again would.
		expect(p.picks()[0]?.record?.id).toBe(`fx-${nullifier.toString(16)}`)
		await p.driver.sendRest(p.machine().batch as BatchRun, p.dispatch, p.signal)
		expect(p.picks().map((x) => x.state)).toEqual(["bridged", "bridged", "bridged", "bridged"])
		expect(prove).toHaveBeenCalledTimes(3)
	})

	// Fails if a build that refuses the claim, as one without an exit co-signer refuses every send, lets a batch or Send
	// the rest reach the wallet: the page reads that refusal before any proof or send.
	test("where the build refuses the claim, neither a batch nor Send the rest reaches the wallet", async () => {
		const p = await page()
		p.control.failNext("send", "REVERTED")
		await p.bridge(160n * USDC)
		const batch = p.machine().batch as BatchRun
		const sent = p.control.state().sent.l1
		p.refuseClaim("READ_ONLY")
		const prove = vi.spyOn(p.session, "prove")
		await p.driver.sendRest(batch, p.dispatch, p.signal)
		await p.bridge(100n * USDC)
		expect([prove.mock.calls.length, p.control.state().sent.l1]).toEqual([0, sent])
		expect(p.events.filter((e) => e.type === "refused").map((e) => (e.type === "refused" ? e.code : null))).toEqual([
			"READ_ONLY",
			"READ_ONLY",
		])
	})

	// Fails if Send the rest proves a pick whose note gained a record since the batch stopped, as from another tab.
	test("Send the rest settles before any proof on an open pick whose note has a record by now", async () => {
		const p = await page()
		p.control.failNext("send", "REVERTED")
		await p.bridge(160n * USDC)
		const batch = p.machine().batch as BatchRun
		const [pick] = batch.picks.filter((x) => x.state === "open")
		const note = (pick as BatchPick).note
		const other: BridgeRecordView = {
			id: "elsewhere",
			nullifier: nullifierOf(note),
			recipient: ACCOUNTS.aztec,
			amount: 1n,
			step: "submitted",
		}
		const records = p.session.records.bind(p.session)
		vi.spyOn(p.session, "records").mockImplementation(async () => [...(await records()), other])
		const prove = vi.spyOn(p.session, "prove")
		await p.driver.sendRest(batch, p.dispatch, p.signal)
		const placed = p.picks().find((x) => x.note === note)
		expect([prove.mock.calls.length, placed?.state, placed?.code]).toEqual([0, "unconfirmed", "UNCERTAIN"])
	})

	// Fails if the journal check reads a nullifier for a note the batch does not take: the pool client derives none
	// for a note it no longer holds, which would stop a valid batch.
	test("a batch reads the journal for its own picks only, so a note the pool client refuses elsewhere cannot stop it", async () => {
		const p = await page()
		// A is held, so the batch takes B, C and D.
		p.driver.hold(new Set([A]))
		const nullifier = p.session.nullifierOf.bind(p.session)
		vi.spyOn(p.session, "nullifierOf").mockImplementation(async (c) => {
			if (c === A) throw new BridgeFailure("NOTE_NOT_FOUND")
			return nullifier(c)
		})
		const records = p.session.records.bind(p.session)
		const prior: BridgeRecordView = { id: "x", nullifier: 1n, recipient: ACCOUNTS.aztec, amount: 1n, step: "submitted" }
		vi.spyOn(p.session, "records").mockImplementation(async () => [...(await records()), prior])
		await p.bridge(130n * USDC)
		expect(p.picks().map((x) => [x.note, x.state])).toEqual([
			[B, "bridged"],
			[C, "bridged"],
			[D, "bridged"],
		])
	})

	// Fails if a note whose record went through unread, which no hold names yet, can join a batch while the pool's
	// reading still lists it approved: a one-note Submit answers from that record first.
	test("a batch run that would take a note whose journal record went through unread settles before any proof, that note held", async () => {
		const p = await page()
		const unread: BridgeRecordView = {
			id: "u",
			nullifier: nullifierOf(A),
			recipient: ACCOUNTS.aztec,
			amount: 100n * USDC,
			step: { error: "MINED_UNREAD" },
			l1TxHash: `0x${"cd".repeat(32)}`,
		}
		vi.spyOn(p.session, "records").mockResolvedValue([unread])
		const before = p.bridges()
		const prove = vi.spyOn(p.session, "prove")
		await p.bridge(230n * USDC)
		expect(p.picks().map((x) => [x.state, x.code])).toEqual([
			["unconfirmed", "MINED_UNREAD"],
			["open", undefined],
			["open", undefined],
			["open", undefined],
		])
		expect([prove.mock.calls.length, p.bridges()]).toEqual([0, before])
	})

	// Fails if a run stopped during its journal read remembers what that read found, or goes on to its preflight or
	// proofs: it ends there, as Check again drops an answer that lands after it was overtaken.
	test.each([
		["while it reads the pick's record against the chain", "recover"],
		["while its journal read is still out", "records"],
	] as const)("a batch run stopped %s remembers nothing of it, and neither preflights nor proves", async (_when, at) => {
		const p = await page()
		const stop = new AbortController()
		const unread: BridgeRecordView = {
			id: "u",
			nullifier: nullifierOf(A),
			recipient: ACCOUNTS.aztec,
			amount: 100n * USDC,
			step: { error: "MINED_UNREAD" },
			l1TxHash: `0x${"cd".repeat(32)}`,
		}
		const records = vi.spyOn(p.session, "records").mockResolvedValue([unread])
		if (at === "records")
			records.mockImplementationOnce(async () => {
				stop.abort()
				return [unread]
			})
		vi.spyOn(p.session, "recover").mockImplementation(async () => {
			if (at === "recover") stop.abort()
			return []
		})
		const preflight = vi.spyOn(p.session, "preflight")
		const prove = vi.spyOn(p.session, "prove")
		const nullifiers = vi.spyOn(p.session, "nullifierOf")
		await p.driver.submitBatch({ amount: 230n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, stop.signal)
		records.mockResolvedValue([])
		expect([preflight.mock.calls.length, prove.mock.calls.length]).toEqual([0, 0])
		// Stopped at the journal read, it reads nothing more for its picks.
		if (at === "records") expect(nullifiers).not.toHaveBeenCalled()
		expect((await p.driver.bridgeable()).left).not.toContainEqual({ note: A, why: "busy" })
	})

	// Fails if a run whose wallet moved during its journal read still preflights: that replaces the binding and asks the
	// wallet to simulate, for a run that then stops CONTEXT_CHANGED.
	test("a batch run whose sender switches during its journal read stops before its preflight", async () => {
		const p = await page()
		vi.spyOn(p.session, "records").mockImplementationOnce(async () => {
			p.switchSender("0x00000000000000000000000000000000000000c3")
			return []
		})
		const preflight = vi.spyOn(p.session, "preflight")
		const prove = vi.spyOn(p.session, "prove")
		await p.bridge(230n * USDC)
		expect([preflight.mock.calls.length, prove.mock.calls.length, p.machine().failure?.code]).toEqual([0, 0, "CONTEXT_CHANGED"])
	})

	// Fails if a batch stopped while it reads its notes still starts its run: the run would read the journal and
	// reserve its picks for a screen that is gone.
	test("a batch stopped while it reads its notes starts no run", async () => {
		const p = await page()
		const stop = new AbortController()
		const notes = await p.session.notes()
		vi.spyOn(p.session, "notes").mockImplementationOnce(async () => {
			stop.abort()
			return notes
		})
		const records = vi.spyOn(p.session, "records")
		await p.driver.submitBatch({ amount: 230n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, stop.signal)
		expect(records).not.toHaveBeenCalled()
	})

	// Fails if the run reads the journal twice, to mark its picks and then to classify them: a record that is claimed
	// in between leaves the second read without it, and the pick would be proved again. `recover` lists no claimed
	// bridge, so only its own mined hash speaks for it.
	test("a batch run classifies its picks on the journal read that marked them, so a record claimed meanwhile is never proved again", async () => {
		const p = await page()
		const moved: BridgeRecordView = {
			id: "moved",
			nullifier: nullifierOf(A),
			recipient: ACCOUNTS.aztec,
			amount: 100n * USDC,
			step: "submitted",
			l1TxHash: `0x${"cd".repeat(32)}`,
		}
		vi.spyOn(p.session, "records").mockResolvedValue([]).mockResolvedValueOnce([moved])
		vi.spyOn(p.session, "recover").mockResolvedValue([])
		vi.spyOn(p.session, "l1TxState").mockResolvedValue("mined")
		const prove = vi.spyOn(p.session, "prove")
		await p.bridge(230n * USDC)
		expect(prove).not.toHaveBeenCalled()
		expect(p.picks().map((x) => [x.note, x.state, x.record?.id])).toEqual([
			[A, "unconfirmed", "moved"],
			[B, "open", undefined],
			[C, "open", undefined],
			[D, "open", undefined],
		])
	})

	// Fails if the run's journal settle takes a note read neither unspent nor spent as spent elsewhere and closes it, or
	// takes our own pending hash as beaten when the note reads spent or neither way: that pick shows what is known, and
	// nothing is proved.
	test.each([
		[
			"an open record with no live transaction, the note exiting",
			undefined,
			"unknown",
			"exiting",
			["unconfirmed", "NOTE_UNREAD"],
			false,
		],
		[
			"an open record with no live transaction, the note missing from the reading",
			undefined,
			"unknown",
			"missing",
			["unconfirmed", "NOTE_UNREAD"],
			false,
		],
		["its own hash pending, the note spent", `0x${"cd".repeat(32)}`, "pending", "spent", ["unconfirmed", "IN_FLIGHT"], true],
		["its own hash pending, the note exiting", `0x${"cd".repeat(32)}`, "pending", "exiting", ["unconfirmed", "IN_FLIGHT"], true],
		["its own hash pending, the note missing", `0x${"cd".repeat(32)}`, "pending", "missing", ["unconfirmed", "IN_FLIGHT"], true],
	] as const)(
		"a batch run whose pick has %s settles that pick as known, before any proof",
		async (_name, l1TxHash, tx, status, placed, held) => {
			const p = await page()
			const open: BridgeRecordView = {
				id: "o",
				nullifier: nullifierOf(A),
				recipient: ACCOUNTS.aztec,
				amount: 100n * USDC,
				step: "submitted",
				...(l1TxHash ? { l1TxHash } : {}),
			}
			const all = await p.session.notes()
			const read =
				status === "missing" ? all.filter((n) => n.commitment !== A) : all.map((n) => (n.commitment === A ? { ...n, status } : n))
			// The selection reads A approved; the run's own read, from its journal read on, does not.
			const notes = vi.spyOn(p.session, "notes")
			const records = vi.spyOn(p.session, "records").mockImplementation(async () => {
				notes.mockResolvedValue(read)
				return [open]
			})
			vi.spyOn(p.session, "recover").mockResolvedValue([])
			vi.spyOn(p.session, "l1TxState").mockResolvedValue(tx)
			const prove = vi.spyOn(p.session, "prove")
			await p.bridge(230n * USDC)
			expect([prove.mock.calls.length, p.picks()[0]?.state, p.picks()[0]?.code]).toEqual([0, ...placed])
			// Only a hold of our own pending hash keeps A busy; nothing closes it.
			records.mockResolvedValue([])
			notes.mockRestore()
			expect((await p.driver.bridgeable()).left.some((l) => l.note === A && l.why === "busy")).toBe(held)
		},
	)

	// Fails if a batch whose journal read fails proves or sends anyway, or says a pick may be out: the run stopped
	// before its proofs, so each pick is open.
	test("a batch run whose journal read fails ends as that failure with nothing proved, every pick open", async () => {
		const p = await page()
		const before = p.bridges()
		vi.spyOn(p.session, "records").mockRejectedValue(new BridgeFailure("RPC_FAILED"))
		const prove = vi.spyOn(p.session, "prove")
		await p.bridge(130n * USDC)
		expect([p.machine().failure?.code, p.machine().failure?.during]).toEqual(["RPC_FAILED", "preparing"])
		expect(p.picks().every((x) => x.state === "open" && x.code === undefined)).toBe(true)
		expect([prove.mock.calls.length, p.bridges()]).toEqual([0, before])
	})

	test("the wallet's no puts every record back as it was and leaves each pick open", async () => {
		const p = await page()
		const [note] = await p.session.notes()
		p.control.failNext("send", "REVERTED")
		await p.driver.submit({ note: note as PoolNoteView, amount: 100n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal)
		const before = p.bridges()
		expect(before).toMatchObject([{ note: A, state: "reverted" }])
		p.dispatch({ type: "reset" })

		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		expect(p.bridges()).toEqual(before)
		expect(p.machine().notices.at(-1)).toEqual({ kind: "declined" })
		expect(p.picks().map((x) => [x.state, x.code])).toEqual(Array(3).fill(["open", "WALLET_REJECTED"]))
		expect(p.control.state().sent.l1).toBe(1)
	})

	test("a run that threw shows a pick whose record stayed hashless unconfirmed, and the others open", async () => {
		const p = await page()
		// The fixture's journal keeps a hashless record for the first note, as a failed restore leaves one.
		p.control.failNext("submit", "UNCERTAIN")
		await p.bridge(200n * USDC)
		expect(p.picks().map((x) => [x.note, x.state, pickActions(x)])).toEqual([
			[A, "unconfirmed", ["check", "retry"]],
			[B, "open", ["send-rest"]],
			[C, "open", ["send-rest"]],
		])
		expect(p.control.state().sent.l1).toBe(0)
	})

	test("a run stopped by one note's earlier transaction leaves the other picks open without that note's code", async () => {
		const p = await page()
		p.control.failNext("submit", "MINED_UNREAD")
		await p.bridge(200n * USDC)
		expect(p.picks().map((x) => [x.state, x.code])).toEqual(Array(3).fill(["open", undefined]))
	})

	// Fails if a run stopped before its send by one note's earlier transaction keeps another pick's older revert as its
	// code: that pick would read Reverted for a run that sent nothing.
	test("a run stopped by one note's earlier transaction leaves a pick whose older attempt reverted open without that revert", async () => {
		const p = await page()
		const b = (await p.session.notes()).find((n) => n.commitment === B) as PoolNoteView
		p.control.failNext("send", "REVERTED")
		await p.driver.submit({ note: b, amount: 60n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal)
		p.dispatch({ type: "reset" })
		const sent = p.control.state().sent.l1
		p.control.failNext("submit", "MINED_UNREAD")
		await p.bridge(200n * USDC)
		expect(p.picks().map((x) => [x.note, x.state, x.code])).toEqual([
			[A, "open", undefined],
			[B, "open", undefined],
			[C, "open", undefined],
		])
		expect(p.control.state().sent.l1).toBe(sent)
	})

	test("a single note's Send the rest that went through stays so with its hash: past a failed read, a reading with no record, and a record read back unread, which holds the note", async () => {
		const p = await page()
		p.control.failNext("send", "COPIED")
		await p.bridge(160n * USDC)
		const b = () => p.picks().find((x) => x.note === B) as BatchPick
		expect(b().state).toBe("open")
		const l1TxHash = `0x${"cd".repeat(32)}` as const
		const records = vi.spyOn(p.session, "records")
		// The reads after the run fail from its send on: Send the rest reads the journal before it proves.
		vi.spyOn(p.session, "submit").mockImplementationOnce(async () => {
			records.mockRejectedValue(new BridgeFailure("RPC_FAILED"))
			throw new BridgeFailure("MINED_UNREAD", { l1TxHash })
		})
		await p.driver.sendRest(p.machine().batch as BatchRun, p.dispatch, p.signal)
		const unread = ["unconfirmed", "MINED_UNREAD", l1TxHash, ["check"]]
		expect([b().state, b().code, b().l1TxHash, pickActions(b())]).toEqual(unread)
		// Check again with no record and no event for the note: nothing displaces what is known.
		records.mockResolvedValue([])
		vi.spyOn(p.session, "recover").mockResolvedValue([])
		await p.driver.checkPick(b(), ACCOUNTS.aztec, p.dispatch, p.signal)
		expect([b().state, b().code, b().l1TxHash, pickActions(b())]).toEqual(unread)
		// The journal's record read back unread keeps it so, and holds the note against another Submit.
		const record: BridgeRecordView = {
			id: "unread",
			nullifier: nullifierOf(B),
			recipient: ACCOUNTS.aztec,
			amount: 60n * USDC,
			l1TxHash,
			step: { error: "MINED_UNREAD" },
		}
		records.mockResolvedValue([record])
		await p.driver.checkPick(b(), ACCOUNTS.aztec, p.dispatch, p.signal)
		expect([b().state, b().code, b().l1TxHash, pickActions(b())]).toEqual(unread)
		const note = (await p.session.notes()).find((n) => n.commitment === B) as PoolNoteView
		await p.driver.submit({ note, amount: 60n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal)
		expect(p.machine().notices.at(-1)).toEqual({ kind: "refused", code: "MINED_UNREAD" })
	})

	describe("a pick whose transaction went through, unread, moves only on its bridge or on a record of that transaction", () => {
		const H = `0x${"cd".repeat(32)}` as const
		const OTHER = `0x${"ef".repeat(32)}` as const
		const ofB = (step: BridgeRecordView["step"], l1TxHash?: Hash): BridgeRecordView => ({
			id: "b",
			nullifier: nullifierOf(B),
			recipient: ACCOUNTS.aztec,
			amount: 60n * USDC,
			...(l1TxHash ? { l1TxHash } : {}),
			step,
		})
		const submitB = async (p: Page) => {
			const note = (await p.session.notes()).find((n) => n.commitment === B) as PoolNoteView
			await p.driver.submit({ note, amount: 60n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal)
			return p.machine().notices.at(-1)
		}
		/** Whether a selection leaves B out as held: this page's hold, released only by evidence. */
		const busy = async (p: Page) => (await p.driver.bridgeable()).left.some((l) => l.note === B && l.why === "busy")
		type Verify = BridgeRecordView[] | "fail"
		/**
		 * `rest`: B's Send the rest ended MINED_UNREAD with H (`hashless`: with none), and the run's own reading of
		 * B answered `verify`. `guard`: a three-note run whose guard raised MINED_UNREAD with H, naming no note,
		 * its readings answering `verify`.
		 */
		async function start(p: Page, how: "rest" | "hashless" | "guard", records: MockInstance, verify: Verify) {
			const read = () =>
				verify === "fail" ? records.mockRejectedValue(new BridgeFailure("RPC_FAILED")) : records.mockResolvedValue(verify)
			if (how === "guard") {
				vi.spyOn(p.batchPort, "submit").mockImplementationOnce(async () => {
					read()
					throw new BridgeFailure("MINED_UNREAD", { l1TxHash: H })
				})
				return p.bridge(200n * USDC)
			}
			p.control.failNext("send", "COPIED")
			await p.bridge(160n * USDC)
			// The reading after the run starts at its send: Send the rest reads the journal before it proves.
			vi.spyOn(p.session, "submit").mockImplementationOnce(async () => {
				read()
				throw new BridgeFailure("MINED_UNREAD", how === "rest" ? { l1TxHash: H } : {})
			})
			await p.driver.sendRest(p.machine().batch as BatchRun, p.dispatch, p.signal)
			if (verify === "fail") expect(await submitB(p)).toEqual({ kind: "refused", code: "MINED_UNREAD" })
		}
		/** What Check again on `of` (B unless named) reads after the run. */
		type Reading = { records: Verify; recover?: BridgeRecordView[]; tx?: L1TxState; spent?: true; exiting?: true; of?: bigint }
		const HELD = ["unconfirmed", "MINED_UNREAD", H, ["check"]]
		const H_UPPER = `0x${"CD".repeat(32)}` as const
		const unreadOfA: BridgeRecordView = {
			...ofB({ error: "MINED_UNREAD" }, OTHER),
			id: "a",
			nullifier: nullifierOf(A),
			amount: 100n * USDC,
		}
		test.each<[string, "rest" | "hashless" | "guard", Verify, Reading, unknown[], UiCode | null, boolean]>([
			["R1: the read fails", "rest", "fail", { records: "fail" }, HELD, "MINED_UNREAD", true],
			["R2: no record and no event, the note unspent", "rest", "fail", { records: [] }, HELD, "MINED_UNREAD", true],
			["R2: no record and no event, the note spent", "rest", "fail", { records: [], spent: true }, HELD, "MINED_UNREAD", true],
			[
				"R2: H not visible, its record open and the RPC without it",
				"rest",
				"fail",
				{ records: [ofB("submitted", H)] },
				HELD,
				"MINED_UNREAD",
				true,
			],
			[
				"R2: an inconsistent record of H",
				"rest",
				"fail",
				{ records: [ofB({ error: "RPC_INCONSISTENT" }, H)] },
				HELD,
				"MINED_UNREAD",
				true,
			],
			["R3: H pending at the RPC", "rest", "fail", { records: [ofB("submitted", H)], tx: "pending" }, HELD, "MINED_UNREAD", true],
			["R3: H read back unread", "rest", "fail", { records: [ofB({ error: "MINED_UNREAD" }, H)] }, HELD, "MINED_UNREAD", true],
			[
				"R3: a hashless pick takes an unread record's hash",
				"hashless",
				"fail",
				{ records: [ofB({ error: "MINED_UNREAD" }, H)] },
				HELD,
				"MINED_UNREAD",
				true,
			],
			[
				"R4: an earlier attempt's revert",
				"rest",
				"fail",
				{ records: [ofB({ error: "REVERTED" }, OTHER)] },
				HELD,
				"MINED_UNREAD",
				true,
			],
			[
				"R5: the note's bridge",
				"rest",
				"fail",
				{ records: [], recover: [ofB("mined", H)] },
				["bridged", undefined, undefined, []],
				null,
				false,
			],
			["R5: a claimed record", "rest", "fail", { records: [ofB("claimed", H)] }, ["claimed", undefined, undefined, []], null, false],
			[
				"R2: a record read as consumed elsewhere, which for a note gone through is its own spend",
				"rest",
				"fail",
				{ records: [ofB({ error: "CONSUMED_ELSEWHERE" }, OTHER)] },
				HELD,
				"MINED_UNREAD",
				true,
			],
			[
				"R6: H reverted",
				"rest",
				"fail",
				{ records: [ofB({ error: "REVERTED" }, H)] },
				["open", "REVERTED", undefined, ["send-rest"]],
				null,
				false,
			],
			// Fails if a held pick released on its own revert is left open while the same reading shows its note neither
			// unspent nor spent: its state is not known, and only Check again reads it.
			[
				"R6: H reverted, the note read exiting",
				"rest",
				"fail",
				{ records: [ofB({ error: "REVERTED" }, H)], exiting: true },
				["unconfirmed", "NOTE_UNREAD", H, ["check"]],
				null,
				false,
			],
			[
				"R6 at the run's own reading: the stop goes as it settles",
				"rest",
				[ofB({ error: "REVERTED" }, H)],
				{ records: "fail" },
				["open", "REVERTED", undefined, ["send-rest"]],
				null,
				false,
			],
			[
				"a guard's, naming no note, its reads failing: not known yet, and no Send again",
				"guard",
				"fail",
				{ records: "fail" },
				["unconfirmed", "NOTE_UNREAD", undefined, ["check"]],
				"MINED_UNREAD",
				false,
			],
			[
				"a guard's, one note unconfirmed and two open: no Send the rest either",
				"guard",
				[ofB("submitted", H)],
				{ records: "fail" },
				["unconfirmed", "UNCERTAIN", H, ["check"]],
				"MINED_UNREAD",
				false,
			],
			[
				"a guard's, while another pick holds another transaction: still not known, and no Send again",
				"guard",
				"fail",
				{ records: [unreadOfA], of: A },
				["unconfirmed", "NOTE_UNREAD", undefined, ["check"]],
				"MINED_UNREAD",
				false,
			],
			// Read unconfirmed with records of their own, the others' Send again is held back while no pick holds the stop,
			// and returns once B does.
			[
				"a guard's, the others read unconfirmed on their own records: once B holds it, their Send again returns",
				"guard",
				[
					{ ...ofB("submitted"), id: "a", nullifier: nullifierOf(A), amount: 100n * USDC },
					{ ...ofB("submitted"), id: "c", nullifier: nullifierOf(C), amount: 40n * USDC },
				],
				{ records: [ofB({ error: "MINED_UNREAD" }, H_UPPER)] },
				["unconfirmed", "MINED_UNREAD", H_UPPER, ["check", "retry"]],
				"MINED_UNREAD",
				true,
			],
			[
				// The others' reads failed after a run that sent nothing: not known yet, so Check again alone, no Send again.
				"a guard's, then B's record read unread with H in any case: B holds it, and the others offer Check again alone",
				"guard",
				"fail",
				{ records: [ofB({ error: "MINED_UNREAD" }, H_UPPER)] },
				["unconfirmed", "MINED_UNREAD", H_UPPER, ["check"]],
				"MINED_UNREAD",
				true,
			],
		])("%s", async (_, how, verify, reading, pick, stop, held) => {
			const p = await page()
			const records = vi.spyOn(p.session, "records")
			await start(p, how, records, verify)
			if (reading.records === "fail") records.mockRejectedValue(new BridgeFailure("RPC_FAILED"))
			else records.mockResolvedValue(reading.records)
			vi.spyOn(p.session, "recover").mockResolvedValue((reading.recover ?? []) as never)
			vi.spyOn(p.session, "l1TxState").mockResolvedValue(reading.tx ?? "unknown")
			const notes = vi.spyOn(p.session, "notes")
			if (reading.spent || reading.exiting) {
				const status = reading.spent ? ("spent" as const) : ("exiting" as const)
				notes.mockResolvedValue((await p.session.notes()).map((n) => (n.commitment === B ? { ...n, status } : n)))
			}
			const of = (note: bigint) => p.picks().find((x) => x.note === note) as BatchPick
			await p.driver.checkPick(of(reading.of ?? B), ACCOUNTS.aztec, p.dispatch, p.signal)
			const actions = screenMode(p.machine(), null, false, null).actions
			expect([of(B).state, of(B).code, of(B).l1TxHash, actions]).toEqual(pick)
			expect(p.machine().failure?.code ?? null).toBe(stop)
			notes.mockRestore()
			// A later pool reading that cannot see the note changes nothing: the pick's own reading decides.
			p.driver.hold(new Set(), new Set())
			expect(await busy(p)).toBe(held)
		})

		test("a pool reading that leaves a held note out keeps it held, refused as gone through, until a reading of its own transaction releases it", async () => {
			const p = await page()
			const records = vi.spyOn(p.session, "records")
			await start(p, "rest", records, "fail")
			p.driver.hold(new Set(), new Set())
			expect([await busy(p), await submitB(p)]).toEqual([true, { kind: "refused", code: "MINED_UNREAD" }])
			// A reading that judged another attempt of the note, cached or begun before this one went through.
			p.driver.hold(new Set(), new Set(), new Map([[B, OTHER]]))
			expect(await busy(p)).toBe(true)
			p.driver.hold(new Set(), new Set(), new Map([[B, H]]))
			expect(await busy(p)).toBe(false)
		})

		test("a later session of the page holds a note gone through before its first reading, also one whose send ended after it opened", async () => {
			// B, C and D are the open notes, so only a selection that takes B reaches 130.
			const held = async (d: ReturnType<Page["again"]>) => {
				let m: BridgeMachine = initialBridge
				await d.submitBatch(
					{ amount: 130n * USDC, recipient: ACCOUNTS.aztec },
					(e) => {
						m = bridgeReducer(m, e)
					},
					p.signal,
				)
				const busyHere = (await d.bridgeable()).left.some((l) => l.note === B && l.why === "busy")
				return [busyHere, (m.batch?.picks ?? []).some((x) => x.note === B)]
			}
			const p = await page()
			const records = vi.spyOn(p.session, "records")
			p.control.failNext("send", "COPIED")
			await p.bridge(160n * USDC)
			let answer: (e: unknown) => void = () => {}
			let asked: () => void = () => {}
			const sending = new Promise<void>((r) => (asked = r))
			vi.spyOn(p.session, "submit").mockImplementationOnce(() => {
				// The reads fail from the send on: Send the rest reads the journal before it proves.
				records.mockRejectedValue(new BridgeFailure("RPC_FAILED"))
				asked()
				return new Promise((_, reject) => (answer = reject))
			})
			const batch = p.machine().batch as BatchRun
			const rest = p.driver.sendRest(batch, p.dispatch, p.signal)
			await sending
			// Signed out and back while the wallet held the send: the new session's driver has had no reading.
			const later = p.again()
			answer(new BridgeFailure("MINED_UNREAD", { l1TxHash: H }))
			await rest
			expect(await held(later)).toEqual([true, false])
			expect(await held(p.again())).toEqual([true, false])
			const seen: BridgeEvent[] = []
			await later.sendRest(batch, (e) => void seen.push(e), p.signal)
			// Still refused, and the held pick is placed as its hold says, with its hash and Check again.
			expect(seen).toEqual([
				{
					type: "picks",
					picks: [{ note: B, state: "unconfirmed", code: "MINED_UNREAD", l1TxHash: H }],
					pressed: true,
				},
			])
		})

		test("of two overlapping Check again calls, only the later one's answer places the pick", async () => {
			const p = await page()
			const records = vi.spyOn(p.session, "records")
			await start(p, "rest", records, "fail")
			vi.spyOn(p.session, "recover").mockResolvedValue([])
			vi.spyOn(p.session, "l1TxState").mockResolvedValue("unknown")
			let fail = (_: unknown) => {}
			records.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
			records.mockResolvedValueOnce([ofB({ error: "REVERTED" }, H)])
			const b = () => p.picks().find((x) => x.note === B) as BatchPick
			const older = p.driver.checkPick(b(), ACCOUNTS.aztec, p.dispatch, p.signal)
			await p.driver.checkPick(b(), ACCOUNTS.aztec, p.dispatch, p.signal)
			fail(new BridgeFailure("RPC_FAILED"))
			await older
			expect([b().state, b().code, p.machine().failure, await busy(p)]).toEqual(["open", "REVERTED", null, false])
		})

		test("a one-note run replaced as it ends MINED_UNREAD still holds its note, with no reading to place it", async () => {
			const p = await page()
			p.control.failNext("send", "COPIED")
			await p.bridge(160n * USDC)
			const replaced = new AbortController()
			const records = vi.spyOn(p.session, "records")
			let before = -1
			vi.spyOn(p.session, "submit").mockImplementationOnce(async () => {
				before = records.mock.calls.length
				replaced.abort()
				throw new BridgeFailure("MINED_UNREAD", { l1TxHash: H })
			})
			await p.driver.sendRest(p.machine().batch as BatchRun, p.dispatch, replaced.signal)
			// No reading after the run: the journal read before it is the only one.
			expect([before, records.mock.calls.length]).toEqual([1, 1])
			expect(await submitB(p)).toEqual({ kind: "refused", code: "MINED_UNREAD" })
		})
	})

	test("a mined revert leaves every pick open, each offering Send the rest", async () => {
		const p = await page()
		p.control.failNext("send", "REVERTED")
		await p.bridge(200n * USDC)
		const hash = p.machine().batch?.l1TxHash
		expect(p.picks().map((x) => [x.state, x.code, x.l1TxHash, pickActions(x)])).toEqual(
			Array(3).fill(["open", "REVERTED", hash, ["send-rest"]]),
		)
		expect(
			p.control
				.state()
				.notes.filter((n) => [A, B, C].includes(BigInt(n.commitment)))
				.map((n) => n.status),
		).toEqual(Array(3).fill("approved"))
	})

	test("a copied subset lists every pick, and Send the rest proves only the open ones at the amounts they were picked for", async () => {
		const p = await page()
		p.control.failNext("send", "COPIED")
		await p.bridge(185n * USDC)
		expect(shown(p.picks())).toEqual([
			[A, 100n * USDC, "bridged"],
			[B, 60n * USDC, "open"],
			[D, 25n * USDC, "open"],
		])
		expect(p.picks()[0]?.record?.l1TxHash).not.toBe(p.machine().batch?.l1TxHash)

		const prove = vi.spyOn(p.session, "prove")
		await p.driver.sendRest(p.machine().batch as NonNullable<BridgeMachine["batch"]>, p.dispatch, p.signal)
		expect(prove.mock.calls.map(([a]) => [a.note, a.amount])).toEqual([
			[B, 60n * USDC],
			[D, 25n * USDC],
		])
		expect(shown(p.picks())).toEqual([
			[A, 100n * USDC, "bridged"],
			[B, 60n * USDC, "bridged"],
			[D, 25n * USDC, "bridged"],
		])
		expect(p.control.state().sent.l1).toBe(2)
	})

	test("a send lost with no hash leaves each pick unconfirmed with Check again and the single retry; Send the rest sends none", async () => {
		const p = await page()
		p.control.failNext("send", "LOST")
		await p.bridge(200n * USDC)
		expect(p.picks().map((x) => [x.state, pickActions(x)])).toEqual(Array(3).fill(["unconfirmed", ["check", "retry"]]))

		const prove = vi.spyOn(p.session, "prove")
		await p.driver.sendRest(p.machine().batch as NonNullable<BridgeMachine["batch"]>, p.dispatch, p.signal)
		expect(prove).not.toHaveBeenCalled()
		const first = p.picks()[0] as BatchPick
		const journal = p.bridges()
		await p.driver.checkPick(first, ACCOUNTS.aztec, p.dispatch, p.signal)
		expect(p.picks()[0]?.state).toBe("unconfirmed")
		expect(p.bridges()).toEqual(journal)
		// A Check again whose read fails sent nothing itself, and says so of that step; the pick still shows its send.
		vi.spyOn(p.session, "records").mockRejectedValueOnce(new BridgeFailure("RPC_FAILED"))
		await p.driver.checkPick(first, ACCOUNTS.aztec, p.dispatch, p.signal)
		expect(p.machine().notices.at(-1)).toEqual({ kind: "refused", code: "RPC_FAILED" })
		expect(messageOf("RPC_FAILED")).toMatch(/this step sent nothing/)
		expect(p.picks()[0]?.state).toBe("unconfirmed")

		// The retry is today's: one Submit of the pick's note, at its amount, with the override.
		const submit = vi.spyOn(p.session, "submit")
		const note = (await p.session.notes()).find((n) => n.commitment === first.note) as PoolNoteView
		const recipient = first.record?.recipient ?? ACCOUNTS.aztec
		await p.driver.submit({ note, amount: first.amount, recipient }, p.dispatch, p.signal, { acceptUncertain: true })
		expect(submit.mock.calls.map((c) => c[3])).toEqual([{ acceptUncertain: true }])
		expect(p.bridges().find((b) => b.note === first.note)).toMatchObject({ state: "mined" })
	})

	// Fails if Check again on a pick reads a reverted last record as leaving the note free after the same reading shows
	// it spent, or shows it neither unspent nor spent: the pick would offer Send the rest for a note gone elsewhere, or
	// one whose state is not known.
	test.each([
		["spent", { state: "closed", code: "CONSUMED_ELSEWHERE" }],
		["exiting", { state: "unconfirmed", code: "NOTE_UNREAD" }],
		["missing", { state: "unconfirmed", code: "NOTE_UNREAD" }],
	] as const)("Check again on an unconfirmed pick whose last attempt reverted, its note read %s", async (status, placed) => {
		const p = await page()
		p.control.failNext("send", "LOST")
		await p.bridge(200n * USDC)
		const first = p.picks()[0] as BatchPick
		expect(pickActions(first)).toContain("check")
		const reverted: BridgeRecordView = {
			id: "reverted",
			nullifier: await p.session.nullifierOf(first.note),
			recipient: ACCOUNTS.aztec,
			amount: first.amount,
			l1TxHash: `0x${"ef".repeat(32)}`,
			step: { error: "REVERTED" },
		}
		vi.spyOn(p.session, "records").mockResolvedValue([reverted])
		const all = await p.session.notes()
		const notes =
			status === "missing"
				? all.filter((n) => n.commitment !== first.note)
				: all.map((n) => (n.commitment === first.note ? { ...n, status } : n))
		vi.spyOn(p.session, "notes").mockResolvedValue(notes)
		await p.driver.checkPick(first, ACCOUNTS.aztec, p.dispatch, p.signal)
		expect(p.picks()[0]).toMatchObject(placed)
	})

	test("a reload's claim set is the connected account's bridges with a note the session lists, as picks not yet ready", async () => {
		const store = memoryStore()
		const first = await page(store)
		await first.bridge(160n * USDC)
		const second = await page(store)
		const pool = await readPool(second.session, [ACCOUNTS.aztec])
		const set = claimSet(pool.bridges, pool.noteOf, ACCOUNTS.aztec)
		expect(set?.recipient).toBe(ACCOUNTS.aztec)
		expect(set?.picks.map((p) => [p.note, p.state, p.claim, p.record.amount])).toEqual([
			[A, "bridged", "waiting", 100n * USDC],
			[B, "bridged", "waiting", 60n * USDC],
		])
		expect(set?.notes.map((n) => n.commitment)).toEqual([A, B])
		expect(claimSet(pool.bridges, pool.noteOf, ACCOUNTS.aztec2)).toBeNull()
		expect(claimSet(pool.bridges, pool.noteOf, null)).toBeNull()
		const oneNote = new Map([...pool.noteOf].filter(([, n]) => n.commitment !== B))
		expect(claimSet(pool.bridges, oneNote, ACCOUNTS.aztec)).toBeNull()
	})

	test("a reload groups one batch's open records by its transaction, and a record with no hash alone", async () => {
		const store = memoryStore()
		const first = await page(store)
		await first.bridge(160n * USDC)
		const hash = first.machine().batch?.l1TxHash
		const note = (await first.session.notes()).find((n) => n.commitment === C) as PoolNoteView
		first.control.hangNext("send")
		void first.driver.submit({ note, amount: 40n * USDC, recipient: ACCOUNTS.aztec }, first.dispatch, first.signal)
		await vi.waitFor(() => expect(first.bridges().find((b) => b.note === C)).toMatchObject({ state: "pending" }))

		const second = await page(store)
		const pool = await readPool(second.session, [ACCOUNTS.aztec])
		const groups = groupBridges([...pool.bridges, ...pool.uncertain.values()])
		expect(groups.map((g) => [g.l1TxHash, g.records.map((r) => r.amount)])).toEqual([
			[hash, [100n * USDC, 60n * USDC]],
			[null, [40n * USDC]],
		])
	})

	// Fails if a pick whose receipt the reads before its chunk no longer show stays in it, or reads claimed: its
	// transaction dropped and its note bridged again at the same amount, as `recover` lists it, as the journal alone
	// reads it, or as a journal record claimed under another receipt.
	test("a pick whose receipt the reads before its chunk no longer show leaves it unread", async () => {
		const p = await page()
		await p.bridge(230n * USDC)
		const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await following
		const [a, b, c] = p.picks() as [BatchPick, BatchPick, BatchPick]
		const shown = (x: BatchPick) => ({ note: x.note, record: { ...(x.record as BridgeRecordView), receipt: message("a1") } })
		p.dispatch({ type: "picks", picks: [a, b, c].map(shown) })
		const ids = { a: a.record?.id, b: b.record?.id, c: c.record?.id }
		const [listed, read] = [p.session.recover.bind(p.session), p.session.records.bind(p.session)]
		vi.spyOn(p.session, "recover").mockImplementation(async (to) =>
			(await listed(to)).flatMap((v) =>
				v.id === ids.b || v.id === ids.c ? [] : [v.id === ids.a ? { ...v, receipt: message("a2") } : v],
			),
		)
		const journal = { [ids.b as string]: "claimable", [ids.c as string]: "claimed" } as const
		vi.spyOn(p.session, "records").mockImplementation(async () =>
			(await read()).map((v) => (journal[v.id] ? { ...v, step: journal[v.id], receipt: message("a2") } : v)),
		)
		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.flatMap(([x]) => x)).toEqual(
			p
				.picks()
				.slice(3)
				.map((x) => x.record?.id),
		)
		expect(p.picks().map((x) => [x.state, x.claim])).toEqual([
			["bridged", "unread"],
			["bridged", "unread"],
			["bridged", "unread"],
			["claimed", undefined],
		])
	})

	// Fails if a failed chunk's reread keeps a pick ready on a bridge found with another receipt than the one it showed,
	// whose message may not be consumable yet, so the next chunk would hand it to the wallet early; or reads a pick
	// claimed, for good, on a claim of another receipt.
	test("a failed chunk's pick found again under another receipt waits on it, or reads unread on its claim", async () => {
		const p = await page()
		await p.bridge(230n * USDC)
		const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await following
		const [a, b] = p.picks() as [BatchPick, BatchPick]
		const shown = (x: BatchPick) => ({ note: x.note, record: { ...(x.record as BridgeRecordView), receipt: message("a1") } })
		p.dispatch({ type: "picks", picks: [a, b].map(shown) })
		let moved = false
		const [listed, read] = [p.session.recover.bind(p.session), p.session.records.bind(p.session)]
		vi.spyOn(p.session, "recover").mockImplementation(async (to) =>
			(await listed(to)).map((v) =>
				v.id === a.record?.id || v.id === b.record?.id ? { ...v, receipt: message(moved ? "a2" : "a1") } : v,
			),
		)
		vi.spyOn(p.session, "records").mockImplementation(async () =>
			(await read()).map((v) => (moved && v.id === b.record?.id ? { ...v, step: "claimed" as const, receipt: message("a2") } : v)),
		)
		vi.spyOn(p.batchPort, "claim").mockImplementationOnce(async () => {
			moved = true
			throw new BridgeFailure("NOT_CLAIMABLE")
		})
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(p.picks().map((x) => [x.state, x.claim])).toEqual([
			["bridged", "waiting"],
			["bridged", "unread"],
			["bridged", "ready"],
			["bridged", "ready"],
		])
		expect(p.picks()[0]?.record?.receipt).toEqual(message("a2"))
	})

	// Fails if a verified pick reopens, offering Send the rest of a note that bridged, on a journal revert read
	// behind: of a transaction other than the receipt it showed, even with its note read unspent by a pool behind,
	// or, for one shown without a receipt, of a note read spent or neither way.
	test.each(["spent", "exiting"] as const)(
		"a failed chunk's pick read reverted stays bridged, unread, unless the revert is its own on an unspent note (one shown without a receipt %s)",
		async (status) => {
			const p = await page()
			await p.bridge(230n * USDC)
			const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
			p.control.advance(6)
			await following
			const [a, b] = p.picks() as [BatchPick, BatchPick]
			p.dispatch({ type: "picks", picks: [{ note: a.note, record: { ...(a.record as BridgeRecordView), receipt: message("a1") } }] })
			let moved = false
			const [listed, read, held] = [
				p.session.recover.bind(p.session),
				p.session.records.bind(p.session),
				p.session.notes.bind(p.session),
			]
			vi.spyOn(p.session, "recover").mockImplementation(async (to) =>
				(await listed(to)).map((v) => (v.id === a.record?.id ? { ...v, receipt: message("a1") } : v)),
			)
			vi.spyOn(p.session, "records").mockImplementation(async () =>
				(await read()).map((v) => {
					if (!moved || (v.id !== a.record?.id && v.id !== b.record?.id)) return v
					const { receipt: _, ...rest } = v
					return { ...rest, step: { error: "REVERTED" } }
				}),
			)
			vi.spyOn(p.session, "notes").mockImplementation(async () =>
				(await held()).map((n) => {
					if (moved && n.commitment === a.note) return { ...n, status: "approved" as const }
					return moved && n.commitment === b.note && status === "exiting" ? { ...n, status } : n
				}),
			)
			vi.spyOn(p.batchPort, "claim").mockImplementationOnce(async () => {
				moved = true
				throw new BridgeFailure("NOT_CLAIMABLE")
			})
			await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
			expect(p.picks().map((x) => [x.state, x.claim])).toEqual([
				["bridged", "unread"],
				["bridged", "unread"],
				["bridged", "ready"],
				["bridged", "ready"],
			])
		},
	)

	test("a claim chunk carries only the ready picks with no claim out, in one Aztec transaction", async () => {
		const p = await page()
		await p.bridge(230n * USDC)
		const wait = vi.spyOn(p.session, "waitClaimable")
		const shown = p.picks().map((x) => x.record)
		const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await following
		expect(
			wait.mock.calls.map(([r]) => r),
			"each wait reads the record its pick shows",
		).toEqual(shown)
		expect(p.picks().map((x) => x.claim)).toEqual(Array(4).fill("ready"))
		const [a, b, c, d] = p.picks() as [BatchPick, BatchPick, BatchPick, BatchPick]
		p.dispatch({ type: "picks", picks: [{ note: a.note, state: "claimed", ...(a.record ? { record: a.record } : {}) }] })
		p.outstanding.claims.set(b.record as BridgeRecordView, `0x${"cc".repeat(32)}`)

		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[c.record?.id, d.record?.id]])
		expect(p.picks().map((x) => x.state)).toEqual(["claimed", "bridged", "claimed", "claimed"])
		expect(p.control.state().sent.aztec).toBe(1)
	})

	// Fails if Check again moves a verified pick on a closed reading that does not show its fate, while recover misses
	// its event: closed as spent elsewhere on a journal record of an earlier attempt (a copy of this bridge, read
	// without its event), or held as gone through on a record of another transaction read unread.
	test.each([
		["consumed elsewhere", { error: "CONSUMED_ELSEWHERE" }, undefined],
		["another transaction gone through, unread", { error: "MINED_UNREAD" }, `0x${"ab".repeat(32)}`],
	] as const)(
		"a verified pick read again with its journal's record %s stays bridged, unread, with Check again",
		async (_name, step, hash) => {
			const p = await page()
			await p.bridge(160n * USDC)
			await followed(p)
			const a = p.picks()[0] as BatchPick
			const [recover, read] = [p.session.recover.bind(p.session), p.session.records.bind(p.session)]
			vi.spyOn(p.session, "recover").mockImplementation(async (to) => (await recover(to)).filter((r) => r.id !== a.record?.id))
			vi.spyOn(p.session, "records").mockImplementation(async () =>
				(await read()).map((v) => {
					if (v.id !== a.record?.id) return v
					const { receipt: _, ...rest } = v
					return { ...rest, step, ...(hash ? { l1TxHash: hash as Hash } : {}) }
				}),
			)
			await p.driver.checkPick(a, ACCOUNTS.aztec, p.dispatch, p.signal)
			const now = p.picks()[0] as BatchPick
			expect([now.state, now.claim, now.code, now.record, pickActions(now)]).toEqual([
				"bridged",
				"unread",
				undefined,
				a.record,
				["check"],
			])
		},
	)

	// Fails if a lagging recover listing outweighs the journal reading a pick's message claimed before its chunk: core drops
	// the claimed record on that read, so the adapter's own check sees only the listing and the claim goes again.
	test("a pick the journal reads claimed before its chunk leaves it claimed though a lagging recover still lists it", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		await followed(p)
		const [a, b] = p.picks() as [BatchPick, BatchPick]
		const read = p.session.records.bind(p.session)
		let reads = 0
		vi.spyOn(p.session, "records").mockImplementation(async () => {
			const first = reads++ === 0
			return (await read()).flatMap((v) => (v.id !== a.record?.id ? [v] : first ? [{ ...v, step: "claimed" as const }] : []))
		})
		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[b.record?.id]])
		expect(p.picks()[0]?.state).toBe("claimed")
	})

	// Fails if Check again leaves a verified pick unread forever when its message was claimed under a replacement
	// transaction a reorganisation included at the same leaf: one claim consumes the message under either.
	test("a verified pick whose message the journal reads claimed under another transaction reads claimed", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		await followed(p)
		const a = p.picks()[0] as BatchPick
		const shown = message("a1") as NonNullable<BridgeRecordView["receipt"]>
		p.dispatch({ type: "picks", picks: [{ note: a.note, record: { ...(a.record as BridgeRecordView), receipt: shown } }] })
		const read = p.session.records.bind(p.session)
		vi.spyOn(p.session, "records").mockImplementation(async () =>
			(await read()).map((v) =>
				v.id === a.record?.id
					? { ...v, step: "claimed" as const, receipt: { ...shown, l1TxHash: `0x${"bb".repeat(32)}` as Hash } }
					: v,
			),
		)
		await p.driver.checkPick(p.picks()[0] as BatchPick, ACCOUNTS.aztec, p.dispatch, p.signal)
		expect(p.picks()[0]?.state).toBe("claimed")
	})

	// Fails if the read before a chunk leaves a pick unread, holding the batch stopped, when the journal reads its
	// message claimed under a replacement transaction a reorganisation included at the same leaf; such a pick is claimed.
	test("a pick whose message the journal reads claimed under another transaction before its chunk leaves it claimed", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		await followed(p)
		const [a, b] = p.picks() as [BatchPick, BatchPick]
		const shown = message("a1") as NonNullable<BridgeRecordView["receipt"]>
		p.dispatch({ type: "picks", picks: [{ note: a.note, record: { ...(a.record as BridgeRecordView), receipt: shown } }] })
		const [listed, read] = [p.session.recover.bind(p.session), p.session.records.bind(p.session)]
		vi.spyOn(p.session, "recover").mockImplementation(async (to) => (await listed(to)).filter((v) => v.id !== a.record?.id))
		vi.spyOn(p.session, "records").mockImplementation(async () =>
			(await read()).map((v) =>
				v.id === a.record?.id
					? { ...v, step: "claimed" as const, receipt: { ...shown, l1TxHash: `0x${"bb".repeat(32)}` as Hash } }
					: v,
			),
		)
		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[b.record?.id]])
		expect(p.picks()[0]?.state).toBe("claimed")
	})

	// Fails if Check again takes a claimed record of an earlier attempt under the note's id, at another amount, as the
	// claim of a verified pick shown without a receipt, whose claim would then never be offered.
	test("a verified pick shown without a receipt stays unread on a claim read at another amount", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		await followed(p)
		const a = p.picks()[0] as BatchPick
		const { receipt: _, ...bare } = a.record as BridgeRecordView
		p.dispatch({ type: "picks", picks: [{ note: a.note, record: bare }] })
		const [recover, read] = [p.session.recover.bind(p.session), p.session.records.bind(p.session)]
		vi.spyOn(p.session, "recover").mockImplementation(async (to) => (await recover(to)).filter((r) => r.id !== a.record?.id))
		vi.spyOn(p.session, "records").mockImplementation(async () =>
			(await read()).map((v) => (v.id === a.record?.id ? { ...v, step: "claimed" as const, amount: v.amount + 1n } : v)),
		)
		await p.driver.checkPick(p.picks()[0] as BatchPick, ACCOUNTS.aztec, p.dispatch, p.signal)
		const now = p.picks()[0] as BatchPick
		expect([now.state, now.claim]).toEqual(["bridged", "unread"])
	})

	// Fails if a claim chunk left pending frees its records for the page's next driver, as after a sign-out and back,
	// so a batch read back waits on them again and sends their claim a second time.
	test("a claim chunk left pending holds its records across a sign-out: read back, they show pending and are never sent again", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		await followed(p)
		const claim = vi.spyOn(p.batchPort, "claim").mockResolvedValueOnce({ txHash: "0xdd", status: "dropped" } as Sent)
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(p.picks().map((x) => [x.claim, x.claimTx])).toEqual(Array(2).fill(["pending", "0xdd"]))
		p.dispatch({ type: "picks", picks: p.picks().map((x) => ({ note: x.note, claim: "waiting" as const })) })
		const again = p.again()
		const following = again.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await following
		await again.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(p.picks().map((x) => [x.claim, x.claimTx])).toEqual(Array(2).fill(["pending", "0xdd"]))
		expect(claim).toHaveBeenCalledTimes(1)
	})

	// Fails if a chunk of a deployment whose claims publish an S1 carries as many claims as one without, leaving the S1's
	// `emit_validity` no room among the entrypoint's calls.
	test("where the deployment's claims publish an S1, a claim chunk carries one claim fewer", async () => {
		const p = await page(memoryStore(), { claimS1: true })
		await p.bridge(230n * USDC)
		const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await following
		const ids = p.picks().map((x) => x.record?.id)
		expect(ids).toHaveLength(4)
		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([x]) => x)).toEqual([ids.slice(0, 3), ids.slice(3)])
	})

	test("a second Submit while one is under way is refused before its own reads, so its disjoint picks never make a second wallet request", async () => {
		const p = await page()
		const notes = vi.spyOn(p.session, "notes")
		p.control.failNext("send", "PENDING")
		void p.bridge(100n * USDC)
		await vi.waitFor(() => expect(p.control.state().sent.l1).toBe(1))
		const reads = notes.mock.calls.length
		expect(await p.bridge(130n * USDC)).toEqual([])
		expect(p.machine().notices.at(-1)).toEqual({ kind: "refused", code: "IN_FLIGHT" })
		expect(notes).toHaveBeenCalledTimes(reads)
		expect(p.control.state().sent.l1).toBe(1)
	})

	test.each([
		["one note", 50n * USDC],
		["two notes", 150n * USDC],
	])(
		"a switch to another eligible sender while Submit reads its notes (%s) is refused CONTEXT_CHANGED, holding nothing and never asking the wallet",
		async (_, amount) => {
			const p = await page()
			const limits = p.batchPort.limits.bind(p.batchPort)
			vi.spyOn(p.batchPort, "limits").mockImplementation(async () => {
				p.switchSender("0x00000000000000000000000000000000000000c3")
				return limits()
			})
			const prove = vi.spyOn(p.session, "prove")
			expect(await p.bridge(amount)).toEqual([])
			expect(p.events).toEqual([{ type: "refused", code: "CONTEXT_CHANGED" }])
			expect([prove.mock.calls.length, p.driver.submitting().size, p.control.state().sent]).toEqual([0, 0, { l1: 0, aztec: 0 }])
		},
	)

	test.each(["a single resend", "Send the rest"] as const)(
		"%s from a frozen screen, once the wallet switched to another eligible sender, is refused CONTEXT_CHANGED naming the account it showed, before any proof or send",
		async (path) => {
			const p = await page()
			// What the frozen screen showed: the separate sender, before the switch.
			const shown = {
				owner: ACCOUNTS.owner,
				account: ACCOUNTS.sender,
				demo: false,
				chainId: p.world.s.walletChain,
				deployment: p.world.deployment.id,
			}
			if (path === "Send the rest") {
				p.control.failNext("send", "REJECTED")
				await p.bridge(160n * USDC)
				expect(p.picks().map((x) => x.state)).toEqual(["open", "open"])
			}
			const prove = vi.spyOn(p.session, "prove")
			const sent = p.control.state().sent
			p.switchSender("0x00000000000000000000000000000000000000c3")
			const [note] = await p.session.notes()
			const batch = p.machine().batch
			if (path === "Send the rest" && batch) await p.driver.sendRest(batch, p.dispatch, p.signal, shown)
			else
				await p.driver.submit({ note: note as PoolNoteView, amount: 50n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal, {
					shown,
				})
			expect(p.events.at(-1)).toEqual({ type: "refused", code: "CONTEXT_CHANGED", drift: { account: ACCOUNTS.sender } })
			expect([prove.mock.calls.length, p.driver.submitting().size, p.control.state().sent]).toEqual([0, 0, sent])
		},
	)

	test("a record claimed elsewhere leaves the claim card's chunk before it is built: the rest of the card claim in one transaction, never a fifth pick it did not show", async () => {
		const p = await page()
		await p.bridge(230n * USDC)
		p.world.update((s) => void s.notes.push({ commitment: E, value: 20n * USDC, label: LABELS.bridgeable, status: "approved" }))
		await p.bridge(20n * USDC)
		const pool = await readPool(p.session, [ACCOUNTS.aztec])
		const set = claimSet(pool.bridges, pool.noteOf, ACCOUNTS.aztec)
		p.dispatch({ type: "reset" })
		p.dispatch({ type: "read-back", recipient: ACCOUNTS.aztec, picks: set?.picks ?? [] })
		const wait = vi.spyOn(p.session, "waitClaimable")
		const shown = p.picks().map((x) => x.record)
		const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal, true)
		p.control.advance(6)
		await following
		expect(
			wait.mock.calls.map(([r]) => r),
			"each wait reads the record its pick shows",
		).toEqual(shown)
		const ids = p.picks().map((x) => x.record?.id)
		expect(ids).toHaveLength(5)
		p.world.update((s) => {
			const r = s.bridges.find((x) => x.id === ids[0])
			if (r) r.state = "claimed"
		})
		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([x]) => x)).toEqual([ids.slice(1, 4)])
		expect(p.machine().failure).toBeNull()
		expect(p.picks().map((x) => x.claim ?? x.state)).toEqual(["claimed", "claimed", "claimed", "claimed", "ready"])
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.at(-1)?.[0]).toEqual([ids[4]])
		expect(batchStage(p.machine())).toBe("claimed")
	})

	test("a chunk refused for a record claimed after the chunk was built marks it claimed from the refusal, so the next chunk leaves it out and the batch reaches claimed", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		await followed(p)
		const [a, b] = p.picks() as [BatchPick, BatchPick]
		const send = p.batchPort.claim.bind(p.batchPort)
		const claim = vi.spyOn(p.batchPort, "claim").mockImplementationOnce(async (ids, on, from) => {
			p.world.update((s) => {
				const r = s.bridges.find((x) => x.id === a.record?.id)
				if (r) r.state = "claimed"
			})
			return send(ids, on, from)
		})
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(p.machine().failure?.code).toBe("NOT_CLAIMABLE")
		expect(p.picks().map((x) => [x.state, x.claim])).toEqual([
			["claimed", undefined],
			["bridged", "ready"],
		])
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[a.record?.id, b.record?.id], [b.record?.id]])
		expect(batchStage(p.machine())).toBe("claimed")
	})

	// The send is the claim's until its answer; the read after a refusal holds only the chunk.
	test.each([
		["the read before the chunk", "claim", (p: Page) => vi.spyOn(p.session, "records").mockReturnValue(new Promise(() => {}))],
		["the claim's own check", "claim", (p: Page) => vi.spyOn(p.batchPort, "claim").mockReturnValue(new Promise(() => {}))],
		[
			"the read after a refused claim",
			null,
			(p: Page) => {
				vi.spyOn(p.batchPort, "claim").mockRejectedValueOnce(new BridgeFailure("RPC_FAILED"))
				return vi.spyOn(p.session, "nullifierOf").mockReturnValue(new Promise(() => {}))
			},
		],
	] as const)(
		"a claim whose %s never settles holds the send and the chunk only until the screen goes, and nothing reaches the wallet",
		async (_wait, holder, hang) => {
			const p = await page()
			await p.bridge(160n * USDC)
			await followed(p)
			const sent = p.control.state().sent.aztec
			const hung = hang(p)
			const run = new AbortController()
			const claiming = p.driver.claimBatch(p.picks(), p.dispatch, run.signal)
			await vi.waitFor(() => expect(hung).toHaveBeenCalled())
			expect([p.driver.claiming(), p.outstanding.lock.holder()]).toEqual([true, holder])
			expect(p.picks().map((x) => x.claim)).toEqual(["sending", "sending"])
			run.abort()
			await claiming
			const out = [p.driver.claiming(), p.outstanding.lock.holder(), p.outstanding.claims.size, p.control.state().sent.aztec]
			expect(out).toEqual([false, null, 0, sent])
		},
	)

	test.each([
		["to another account", (r: BridgeRecordView): BridgeRecordView => ({ ...r, recipient: ACCOUNTS.aztec2 })],
		[
			"at another amount",
			(r: BridgeRecordView): BridgeRecordView => ({ ...r, amount: r.amount - 1n, step: { error: "CONSUMED_ELSEWHERE" } }),
		],
	])(
		"the read before a chunk keeps a bridge recover lists at the card's amount over an earlier attempt %s, and leaves one listed at another amount unread, which Check again never hands to that attempt",
		async (_attempt, earlier) => {
			const p = await page()
			await p.bridge(160n * USDC)
			await followed(p)
			const [a, b] = p.picks() as [BatchPick, BatchPick]
			const records = p.session.records.bind(p.session)
			const recover = p.session.recover.bind(p.session)
			// Earlier attempts under both ids, as the journal could keep them.
			vi.spyOn(p.session, "records").mockImplementation(async () =>
				(await records()).map((r) => (r.id === a.record?.id || r.id === b.record?.id ? earlier(r) : r)),
			)
			// A bridge under a's id at another amount than the card showed.
			vi.spyOn(p.session, "recover").mockImplementation(async (to) =>
				(await recover(to)).map((r) => (r.id === a.record?.id ? { ...r, amount: r.amount + 1n } : r)),
			)
			const claim = vi.spyOn(p.batchPort, "claim")
			await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
			expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[b.record?.id]])
			expect(p.picks().map((x) => x.claim ?? x.state)).toEqual(["unread", "claimed"])
			await p.driver.checkPick(p.picks()[0] as BatchPick, ACCOUNTS.aztec, p.dispatch, p.signal)
			expect(p.picks()[0]).toMatchObject({
				state: "bridged",
				claim: "unread",
				record: { recipient: ACCOUNTS.aztec, amount: a.record?.amount },
			})
		},
	)

	test("a bridged outcome whose record reads claimed places its pick claimed, with no claim to wait on", async () => {
		const p = await page()
		const submit = p.batchPort.submit.bind(p.batchPort)
		vi.spyOn(p.batchPort, "submit").mockImplementation(async (ps, as, on) =>
			(await submit(ps, as, on)).map((o, i) =>
				i === 0 && o.outcome === "bridged" ? { ...o, record: { ...o.record, step: "claimed" as const } } : o,
			),
		)
		await p.bridge(160n * USDC)
		expect(p.picks().map((x) => [x.state, x.claim])).toEqual([
			["claimed", undefined],
			["bridged", "waiting"],
		])
	})

	test("a run that threw shows a note another device bridged meanwhile as bridged, found by recover, and follows its claim", async () => {
		const p = await page()
		const submit = p.batchPort.submit.bind(p.batchPort)
		vi.spyOn(p.batchPort, "submit").mockImplementationOnce(async (ps, as, on) => {
			bridgedElsewhere(p, B, 60n * USDC)
			return submit(ps, as, on)
		})
		await p.bridge(160n * USDC)
		expect(p.machine().failure?.code).toBe("CONSUMED_ELSEWHERE")
		expect(p.picks().map((x) => [x.note, x.state, x.claim])).toEqual([
			[A, "open", undefined],
			[B, "bridged", "waiting"],
		])
		await followed(p)
		expect(p.picks()[1]?.claim).toBe("ready")
	})

	test("a run that threw while the notes could not be read leaves each pick unconfirmed, never open", async () => {
		const p = await page()
		const notes = vi.spyOn(p.session, "notes")
		const submit = p.batchPort.submit.bind(p.batchPort)
		vi.spyOn(p.batchPort, "submit").mockImplementationOnce(async (ps, as, on) => {
			notes.mockRejectedValue(new BridgeFailure("RPC_FAILED"))
			return submit(ps, as, on)
		})
		p.control.failNext("send", "REJECTED")
		await p.bridge(160n * USDC)
		expect(p.picks().map((x) => [x.state, x.code])).toEqual(Array(2).fill(["unconfirmed", "UNCERTAIN"]))
	})

	test("a batch claim and a batch send never overlap: Send the rest waits while a chunk is out, a chunk while a run is under way", async () => {
		const p = await copiedAndReady()
		const prove = vi.spyOn(p.session, "prove")
		p.control.hangNext("claim")
		void p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		await vi.waitFor(() => expect(p.picks()[0]?.claim).toBe("sending"))
		await p.driver.sendRest(p.machine().batch as BatchRun, p.dispatch, p.signal)
		expect(prove).not.toHaveBeenCalled()
		expect(p.machine().notices.at(-1)).toEqual({ kind: "refused", code: "IN_FLIGHT" })

		const q = await copiedAndReady()
		q.control.hangNext("prove")
		void q.driver.sendRest(q.machine().batch as BatchRun, q.dispatch, q.signal)
		await vi.waitFor(() => expect(q.machine().phase).toBe("proving"))
		const claim = vi.spyOn(q.batchPort, "claim")
		await q.driver.claimBatch(q.picks(), q.dispatch, q.signal)
		expect(claim).not.toHaveBeenCalled()
		expect(q.machine().notices.at(-1)).toEqual({ kind: "refused", code: "IN_FLIGHT" })
	})

	test("a claim chunk while a token send holds the page's Aztec send is refused with TX_BUSY and claims nothing", async () => {
		const p = await copiedAndReady()
		const claim = vi.spyOn(p.batchPort, "claim")
		const release = p.outstanding.lock.take("send")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim).not.toHaveBeenCalled()
		expect(p.machine().notices.at(-1)).toEqual({ kind: "refused", code: "TX_BUSY" })
		release?.()
	})

	test("a single Send again while a claim chunk is out is refused before any read or proof", async () => {
		const p = await copiedAndReady()
		p.control.hangNext("claim")
		void p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		await vi.waitFor(() => expect(p.picks()[0]?.claim).toBe("sending"))
		const prove = vi.spyOn(p.session, "prove")
		const records = vi.spyOn(p.session, "records")
		const note = (await p.session.notes()).find((n) => n.commitment === B) as PoolNoteView
		const record = await p.driver.submit({ note, amount: 60n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal, {
			acceptUncertain: true,
		})
		expect(record).toBeNull()
		expect(p.events.at(-1)).toEqual({ type: "refused", code: "IN_FLIGHT" })
		expect(records).not.toHaveBeenCalled()
		expect(prove).not.toHaveBeenCalled()
	})

	test("a bridged note with no record left that recover misses reads unread with Check again before its chunk or on Check again, never claimed, and the other claims meanwhile", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		await followed(p)
		const a = p.picks()[0] as BatchPick
		// A copied bridge: on chain, in no journal here, and an RPC read that misses its event.
		p.world.update((s) => {
			for (const r of s.bridges) if (r.id === a.record?.id) r.forgotten = true
		})
		const recover = p.session.recover.bind(p.session)
		const missed = vi
			.spyOn(p.session, "recover")
			.mockImplementation(async (to) => (await recover(to)).filter((r) => r.id !== a.record?.id))
		const claim = vi.spyOn(p.batchPort, "claim")
		const unread = (b: string | undefined) => {
			expect(p.picks().map((x) => x.claim ?? x.state)).toEqual(["unread", b])
			expect(pickActions(p.picks()[0] as BatchPick)).toEqual(["check"])
		}
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[p.picks()[1]?.record?.id]])
		unread("claimed")
		await p.driver.checkPick(p.picks()[0] as BatchPick, ACCOUNTS.aztec, p.dispatch, p.signal)
		unread("claimed")
		missed.mockRestore()
		await p.driver.checkPick(p.picks()[0] as BatchPick, ACCOUNTS.aztec, p.dispatch, p.signal)
		await followed(p)
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(batchStage(p.machine())).toBe("claimed")
	})

	// Fails if Check again reads a verified pick unconfirmed, offering Send again for a note that bridged, on a reading
	// that shows nothing of its bridge while recover misses its event and a pool behind reads its note unspent: no
	// record of it left here, or its open record read without the receipt.
	test.each(["no record left", "an open record read without its receipt"] as const)(
		"a verified pick read again with %s and its note unspent stays bridged, unread, with Check again",
		async (reading) => {
			const p = await page()
			await p.bridge(160n * USDC)
			await followed(p)
			const a = p.picks()[0] as BatchPick
			const [recover, read, held] = [
				p.session.recover.bind(p.session),
				p.session.records.bind(p.session),
				p.session.notes.bind(p.session),
			]
			vi.spyOn(p.session, "recover").mockImplementation(async (to) => (await recover(to)).filter((r) => r.id !== a.record?.id))
			vi.spyOn(p.session, "notes").mockImplementation(async () =>
				(await held()).map((n) => (n.commitment === a.note ? { ...n, status: "approved" as const } : n)),
			)
			if (reading === "no record left")
				p.world.update((s) => {
					for (const r of s.bridges) if (r.id === a.record?.id) r.forgotten = true
				})
			else
				vi.spyOn(p.session, "records").mockImplementation(async () =>
					(await read()).map((v) => {
						if (v.id !== a.record?.id) return v
						const { receipt: _, ...rest } = v
						return { ...rest, step: "mined" as const }
					}),
				)
			await p.driver.checkPick(a, ACCOUNTS.aztec, p.dispatch, p.signal)
			const now = p.picks()[0] as BatchPick
			expect([now.state, now.claim, pickActions(now)]).toEqual(["bridged", "unread", ["check"]])
		},
	)

	test("notes whose messages become ready an Aztec block apart are offered together, in one claim and one approval", async () => {
		const p = await page()
		await p.bridge(160n * USDC)
		const [a, b] = p.picks().map((x) => x.record?.id as string)
		// B's Inbox bucket rolled over inside the Ethereum block: its message lands one checkpoint after A's.
		p.world.update((s) => {
			for (const r of s.bridges) if (r.id === b) r.minedAtAztecBlock++
		})
		const resolved = watchWaits(p)
		void p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await vi.waitFor(() => expect(resolved).toEqual([a]))
		await tick()
		expect(p.picks().map((x) => x.claim)).toEqual(["waiting", "waiting"])
		p.control.advance(6)
		await vi.waitFor(() => expect(p.picks().map((x) => x.claim)).toEqual(["ready", "ready"]))
		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[a, b]])
		expect(p.control.state().sent.aztec).toBe(1)
	})

	test("a message that never becomes ready holds the others only until the bound, then they are offered without it and it is left unread", async () => {
		const p = await page()
		await p.bridge(200n * USDC)
		const [stuck, ...rest] = p.picks().map((x) => x.record?.id as string)
		const resolved = watchWaits(p, stuck)
		void p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await vi.waitFor(() => expect([...resolved].sort()).toEqual([...rest].sort()))
		await tick()
		expect(p.picks().map((x) => x.claim)).toEqual(["waiting", "waiting", "waiting"])
		p.control.advance(READY_TOGETHER_MS / (Number(L1_BLOCK_SECONDS) * 1000))
		await vi.waitFor(() => expect(p.picks().map((x) => x.claim)).toEqual(["unread", "ready", "ready"]))
		expect(pickActions(p.picks()[0] as BatchPick)).toEqual(["check"])
		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([rest])
	})

	test("a claim wait that fails while Send the rest proves marks only its note unread, and the send's own steps still land", async () => {
		const p = await page()
		p.control.failNext("send", "COPIED")
		await p.bridge(185n * USDC)
		let fail: (err: unknown) => void = () => {}
		vi.spyOn(p.session, "waitClaimable").mockImplementationOnce(
			() =>
				new Promise<void>((_, reject) => {
					fail = reject
				}),
		)
		const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		let release: () => void = () => {}
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		const prove = p.session.prove.bind(p.session)
		vi.spyOn(p.session, "prove").mockImplementation(async (a) => {
			await held
			return prove(a)
		})
		const rest = p.driver.sendRest(p.machine().batch as BatchRun, p.dispatch, p.signal)
		await vi.waitFor(() => expect(p.machine().phase).toBe("proving"))
		fail(new BridgeFailure("RPC_FAILED"))
		await following
		expect(p.machine().phase).toBe("proving")
		release()
		await rest
		expect(p.machine().failure).toBeNull()
		expect(p.machine().batch?.l1TxHash).toBe(p.bridges().find((b) => b.note === B)?.l1TxHash)
		expect(p.picks().map((x) => [x.note, x.state, x.claim])).toEqual([
			[A, "bridged", "unread"],
			[B, "bridged", "waiting"],
			[D, "bridged", "waiting"],
		])
	})

	// Fails if a run that threw takes a note read neither unspent nor spent as spent elsewhere and closes it, or as unspent
	// and leaves it open: its state is not known, and only Check again reads it.
	test.each(["exiting", "missing"] as const)(
		"a run that threw shows a note read %s between its reads as not known yet, whether its last record reverted or it has none",
		async (status) => {
			const p = await page()
			const b = (await p.session.notes()).find((n) => n.commitment === B) as PoolNoteView
			p.control.failNext("send", "REVERTED")
			await p.driver.submit({ note: b, amount: 60n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal)
			p.dispatch({ type: "reset" })
			const before = await p.session.notes()
			const after =
				status === "missing"
					? before.filter((n) => n.commitment !== B && n.commitment !== C)
					: before.map((n) => (n.commitment === B || n.commitment === C ? { ...n, status } : n))
			const notes = vi.spyOn(p.session, "notes")
			const submit = p.batchPort.submit.bind(p.batchPort)
			vi.spyOn(p.batchPort, "submit").mockImplementationOnce(async (ps, as, on) => {
				// The first read after the throw still finds B and C unspent; every later one finds them neither way.
				notes.mockImplementationOnce(async () => {
					notes.mockResolvedValue(after)
					return before
				})
				return submit(ps, as, on)
			})
			p.control.failNext("send", "REJECTED")
			await p.bridge(200n * USDC)
			expect(p.picks().map((x) => [x.note, x.state, x.code])).toEqual([
				[A, "open", "WALLET_REJECTED"],
				[B, "unconfirmed", "NOTE_UNREAD"],
				[C, "unconfirmed", "NOTE_UNREAD"],
			])
		},
	)

	test("a run that threw shows a note spent between its reads closed, whether its last record reverted or it has none", async () => {
		const p = await page()
		const b = (await p.session.notes()).find((n) => n.commitment === B) as PoolNoteView
		p.control.failNext("send", "REVERTED")
		await p.driver.submit({ note: b, amount: 60n * USDC, recipient: ACCOUNTS.aztec }, p.dispatch, p.signal)
		p.dispatch({ type: "reset" })
		const before = await p.session.notes()
		const notes = vi.spyOn(p.session, "notes")
		const submit = p.batchPort.submit.bind(p.batchPort)
		vi.spyOn(p.batchPort, "submit").mockImplementationOnce(async (ps, as, on) => {
			// The first read after the throw still finds B and C unspent; every later one finds them spent.
			notes.mockImplementationOnce(async () => {
				spentElsewhere(p, B, C)
				return before
			})
			return submit(ps, as, on)
		})
		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		expect(p.picks().map((x) => [x.note, x.state])).toEqual([
			[A, "open"],
			[B, "closed"],
			[C, "closed"],
		])
	})
})

describe("Send the rest on open picks a hold has since taken", () => {
	const H = `0x${"cd".repeat(32)}` as const
	const H2 = `0x${"ce".repeat(32)}` as const
	/** A record of `note` from another tab: pending at the RPC with `hash`, else hashless. */
	const earlier = (note: bigint, amount: bigint, hash?: Hash, id = `earlier-${note}`): BridgeRecordView => ({
		id,
		nullifier: nullifierOf(note),
		recipient: ACCOUNTS.aztec,
		amount,
		step: "submitted",
		...(hash ? { l1TxHash: hash } : {}),
	})
	/** The journal from here on: its own records and `extra()`'s, `H` and `H2` pending at the RPC. */
	function journalWith(p: Page, extra: () => BridgeRecordView[]) {
		const records = p.session.records.bind(p.session)
		vi.spyOn(p.session, "records").mockImplementation(async () => [...(await records()), ...extra()])
		vi.spyOn(p.session, "l1TxState").mockImplementation(async (h) => (h === H || h === H2 ? "pending" : "unknown"))
	}
	/** A pool reading of the journal as it stands, its holds handed to the driver as the page's refresh does. */
	async function reading(p: Page) {
		const held = holdsOf(await readPool(p.session, [ACCOUNTS.aztec]))
		p.driver.hold(held.inFlight, held.unsettled)
	}
	const noteOf = async (p: Page, n: bigint) => (await p.session.notes()).find((x) => x.commitment === n) as PoolNoteView
	const states = (p: Page) => p.picks().map((x) => [x.note, x.state, x.code, x.l1TxHash, pickActions(x)])
	const rest = (p: Page, batch = p.machine().batch as BatchRun) => p.driver.sendRest(batch, p.dispatch, p.signal)
	const proved = (prove: MockInstance) => prove.mock.calls.map(([a]) => (a as Attempt).note)

	// Fails if a press places an open pick from a reading's memory rather than from the journal and the chain as they
	// stand: however the run before ended, the press places the pick another tab sends with its record's code and hash,
	// proves nothing, and the next press sends the others.
	test.each([
		["a failed journal read", "fail"],
		["a declined send", "decline"],
	] as const)(
		"after %s, a press places a pick another tab sends as its record says, and the next sends the others",
		async (_how, how) => {
			const p = await page()
			const fails = vi.spyOn(p.session, "records")
			if (how === "fail") fails.mockRejectedValueOnce(new BridgeFailure("RPC_FAILED"))
			else p.control.failNext("send", "REJECTED")
			await p.bridge(200n * USDC)
			fails.mockRestore()
			expect(p.picks().map((x) => x.state)).toEqual(["open", "open", "open"])
			journalWith(p, () => [earlier(A, 100n * USDC, H)])
			await reading(p)
			const prove = vi.spyOn(p.session, "prove")
			await rest(p)
			expect([states(p), proved(prove)]).toEqual([
				[
					[A, "unconfirmed", "IN_FLIGHT", H, ["check"]],
					[B, "open", undefined, undefined, ["send-rest"]],
					[C, "open", undefined, undefined, ["send-rest"]],
				],
				[],
			])
			await rest(p)
			expect([proved(prove), p.picks().map((x) => x.state)]).toEqual([
				[B, C],
				["unconfirmed", "bridged", "bridged"],
			])
		},
	)

	// Fails if a press places the picks a reading taken during the wallet's prompt held once the prompt was declined: the
	// run's own records are gone, only that memory holds them until the next reading lands, and Check again could never
	// open them, since no record is left.
	test("a press right after a declined prompt sends the rest, though a reading taken during the prompt holds them", async () => {
		const p = await page()
		let during: Promise<PoolState> | undefined
		const submit = p.batchPort.submit.bind(p.batchPort)
		vi.spyOn(p.batchPort, "submit").mockImplementationOnce((ps, as, on) =>
			submit(ps, as, {
				...on,
				handoff: () => {
					on.handoff()
					during = readPool(p.session, [ACCOUNTS.aztec], p.driver.submitting)
				},
			}),
		)
		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		const held = holdsOf(await during)
		expect(held.unsettled).toEqual(new Set([A, B, C]))
		p.driver.hold(held.inFlight, held.unsettled)
		const prove = vi.spyOn(p.session, "prove")
		await rest(p)
		expect([proved(prove), p.picks().map((x) => x.state)]).toEqual([
			[A, B, C],
			["bridged", "bridged", "bridged"],
		])
	})

	// Fails if a press places a pick Check again opened from the hold of a reading taken before it, or proves a note that
	// another tab has sent again since: the press goes by the journal as it stands.
	test.each([
		["no record since, and a reading from before still holding it", false],
		["another tab's second record of it pending", true],
	] as const)("a pick Check again opened on its record's revert, with %s", async (_how, again) => {
		const p = await page()
		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		let extra = [earlier(A, 100n * USDC, H)]
		journalWith(p, () => extra)
		await reading(p)
		await rest(p)
		extra = [{ ...earlier(A, 100n * USDC, H), step: { error: "REVERTED" } }]
		await p.driver.checkPick(p.picks()[0] as BatchPick, ACCOUNTS.aztec, p.dispatch, p.signal)
		expect(p.picks()[0]).toMatchObject({ state: "open", code: "REVERTED" })
		if (again) extra = [...extra, earlier(A, 100n * USDC, H2, "again")]
		const prove = vi.spyOn(p.session, "prove")
		await rest(p)
		if (again) expect([proved(prove), states(p)[0]]).toEqual([[], [A, "unconfirmed", "IN_FLIGHT", H2, ["check"]]])
		else expect(proved(prove)).toEqual([A, B, C])
	})

	// Fails if a press places one held pick at a time, names another hold than the first, proves anything, or closes a
	// note gone through once a reading finds it spent: every pick this session holds, which no journal read shows, is
	// placed in the one press, gone through before closed, and the next press takes the others.
	test("one press places every pick this session holds, gone through without a hash or closed, and proves nothing", async () => {
		const p = await page()
		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		p.control.failNext("submit", "MINED_UNREAD")
		await p.driver.submit({ note: await noteOf(p, A), amount: 100n * USDC, recipient: ACCOUNTS.aztec }, () => {}, p.signal)
		spentElsewhere(p, A, B)
		for (const n of [A, B]) await p.driver.check({ note: await noteOf(p, n), recipient: ACCOUNTS.aztec }, () => {}, p.signal)
		const prove = vi.spyOn(p.session, "prove")
		await rest(p)
		expect([states(p), p.machine().notices.at(-1), proved(prove)]).toEqual([
			[
				[A, "unconfirmed", "MINED_UNREAD", undefined, ["check"]],
				[B, "closed", "CONSUMED_ELSEWHERE", undefined, []],
				[C, "open", "WALLET_REJECTED", undefined, ["send-rest"]],
			],
			{ kind: "refused", code: "MINED_UNREAD" },
			[],
		])
		await rest(p)
		expect(proved(prove)).toEqual([C])
	})

	// Fails if a press that places a session hold after a failed journal read keeps that read's stop: it proved and sent
	// nothing, as a press the journal read settles, and its screen reads so.
	test("after a failed journal read, a press that places a session hold clears that read's stop", async () => {
		const p = await page()
		const fails = vi.spyOn(p.session, "records").mockRejectedValueOnce(new BridgeFailure("RPC_FAILED"))
		await p.bridge(200n * USDC)
		fails.mockRestore()
		expect(p.machine().failure?.code).toBe("RPC_FAILED")
		spentElsewhere(p, A)
		await p.driver.check({ note: await noteOf(p, A), recipient: ACCOUNTS.aztec }, () => {}, p.signal)
		await rest(p)
		const m = p.machine()
		expect([m.failure, states(p)[0], stoppedBeforeProof(m.batch as BatchRun, m.failure)]).toEqual([
			null,
			[A, "closed", "CONSUMED_ELSEWHERE", undefined, []],
			true,
		])
	})

	// Fails if a press places a pick this session holds while another run sends one of the batch's notes: that run
	// places its note, and the press is refused whole.
	test("a press while another run sends one of its notes places nothing", async () => {
		const p = await page()
		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		const shown = p.machine().batch as BatchRun
		spentElsewhere(p, B)
		await p.driver.check({ note: await noteOf(p, B), recipient: ACCOUNTS.aztec }, () => {}, p.signal)
		p.control.hangNext("send")
		const other = new AbortController()
		void p.driver.submit({ note: await noteOf(p, A), amount: 100n * USDC, recipient: ACCOUNTS.aztec }, () => {}, other.signal)
		await vi.waitFor(() => expect(p.driver.submitting().has(A)).toBe(true))
		await rest(p, shown)
		expect([p.picks().map((x) => x.state), p.machine().notices.at(-1)]).toEqual([
			["open", "open", "open"],
			{ kind: "refused", code: "IN_FLIGHT" },
		])
		other.abort()
	})

	// Fails if a press runs while a new bridge reads its selection, before that run marks any note as sending: two runs
	// would then send at once.
	test("a press while a new bridge reads its selection proves nothing and is refused", async () => {
		const p = await page()
		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		let release = () => {}
		const held = new Promise<void>((r) => (release = r))
		const limits = p.batchPort.limits.bind(p.batchPort)
		vi.spyOn(p.batchPort, "limits").mockImplementationOnce(async () => {
			await held
			return limits()
		})
		const fresh = p.bridge(30n * USDC)
		await vi.waitFor(() => expect(p.batchPort.limits).toHaveBeenCalled())
		const prove = vi.spyOn(p.session, "prove")
		await rest(p)
		expect([proved(prove), p.machine().notices.at(-1)]).toEqual([[], { kind: "refused", code: "IN_FLIGHT" }])
		release()
		await fresh
	})

	// Fails if a press from a screen older than the batch's own run places a pick or goes unanswered: that run holds the
	// batch, and the press is refused whole.
	test("a press while the batch's own run is under way places nothing and is refused", async () => {
		const p = await page()
		p.control.failNext("send", "REJECTED")
		await p.bridge(200n * USDC)
		// The screen as the declined send left it, every pick open.
		const shown = p.machine().batch as BatchRun
		spentElsewhere(p, A)
		await p.driver.check({ note: await noteOf(p, A), recipient: ACCOUNTS.aztec }, () => {}, p.signal)
		await rest(p)
		let release = () => {}
		const held = new Promise<void>((r) => (release = r))
		const prove = p.session.prove.bind(p.session)
		vi.spyOn(p.session, "prove").mockImplementation(async (a: Attempt) => {
			await held
			return prove(a)
		})
		const running = rest(p)
		await vi.waitFor(() => expect(p.machine().batch?.running).toBe(true))
		const before = p.picks()
		await rest(p, shown)
		expect([p.picks(), p.machine().notices.at(-1)]).toEqual([before, { kind: "refused", code: "IN_FLIGHT" }])
		release()
		await running
	})
})
