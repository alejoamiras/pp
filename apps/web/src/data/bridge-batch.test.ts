import { describe, expect, test, vi } from "vitest"
import { groupBridges } from "./bridge-group"
import { createBridgeDriver, createOutstanding, type LiveContext } from "./bridge-driver"
import { type BatchPick, type BridgeEvent, type BridgeMachine, bridgeReducer, initialBridge } from "./bridge-machine"
import { openOwnerSession } from "./chain"
import { createControl } from "./fixtures/control"
import { fixtureL1, selectedAccount } from "./fixtures/l1"
import { ACCOUNTS, LABELS } from "./fixtures/seed"
import { fixtureSessions } from "./fixtures/session"
import { createWorld, type KeyValue } from "./fixtures/world"
import { pickActions } from "./model"
import type { Attempt, BatchPort } from "./ports"
import { holdsOf, readPool } from "./reconcile"
import type { PoolNoteView } from "./stack-types"

const USDC = 1_000_000n
/** The seeded approved note, and three more, so one bridge can take four. */
const [A, B, C, D] = [0x1001n, 0x2001n, 0x2002n, 0x2003n]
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
async function page(store: KeyValue = memoryStore()) {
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
	const ctx = (): LiveContext => ({
		owner: ACCOUNTS.owner,
		account: ACCOUNTS[world.s.selected],
		selected: ACCOUNTS[world.s.selected],
		demo: false,
		chainId: world.s.walletChain,
		deployment: world.deployment.id,
		epoch: 1,
		aztecAccounts: [ACCOUNTS.aztec],
	})
	const session = opened.session
	const outstanding = createOutstanding()
	const driver = createBridgeDriver({
		outstanding,
		session,
		deployment: world.deployment,
		timer: world.timer,
		frame: async () => {},
		context: ctx,
		claimRefusal: () => null,
	})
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
		outstanding,
		dispatch,
		events,
		signal,
		machine: () => m,
		picks: (): readonly BatchPick[] => m.batch?.picks ?? [],
		bridge: (amount: bigint) => driver.submitBatch({ amount, recipient: ACCOUNTS.aztec }, dispatch, signal),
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

		// The retry is today's: one Submit of the pick's note, at its amount, with the override.
		const submit = vi.spyOn(p.session, "submit")
		const note = (await p.session.notes()).find((n) => n.commitment === first.note) as PoolNoteView
		const recipient = first.record?.recipient ?? ACCOUNTS.aztec
		await p.driver.submit({ note, amount: first.amount, recipient }, p.dispatch, p.signal, { acceptUncertain: true })
		expect(submit.mock.calls.map((c) => c[3])).toEqual([{ acceptUncertain: true }])
		expect(p.bridges().find((b) => b.note === first.note)).toMatchObject({ state: "mined" })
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

	test("a claim chunk carries only the ready picks with no claim out, in one Aztec transaction", async () => {
		const p = await page()
		await p.bridge(230n * USDC)
		const following = p.driver.followBatch(p.picks(), p.dispatch, p.signal)
		p.control.advance(6)
		await following
		expect(p.picks().map((x) => x.claim)).toEqual(Array(4).fill("ready"))
		const [a, b, c, d] = p.picks() as [BatchPick, BatchPick, BatchPick, BatchPick]
		p.dispatch({ type: "picks", picks: [{ note: a.note, state: "claimed", ...(a.record ? { record: a.record } : {}) }] })
		p.outstanding.claims.set(b.record?.id as string, `0x${"cc".repeat(32)}`)

		const claim = vi.spyOn(p.batchPort, "claim")
		await p.driver.claimBatch(p.picks(), p.dispatch, p.signal)
		expect(claim.mock.calls.map(([ids]) => ids)).toEqual([[c.record?.id, d.record?.id]])
		expect(p.picks().map((x) => x.state)).toEqual(["claimed", "bridged", "claimed", "claimed"])
		expect(p.control.state().sent.aztec).toBe(1)
	})
})
