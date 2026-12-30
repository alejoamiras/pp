// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { type Address, getAddress } from "viem"
import { afterEach, describe, expect, test } from "vitest"
import { BridgeFailure, messageOf, pageMessageOf, revertCopy, UNCERTAIN_WORST_CASE, type UiCode } from "../../data/errors"
import type { Attempt, Sent, Session } from "../../data/ports"
import type { DataSource } from "../../data/source"
import type { FixtureControl } from "../../data/fixtures/control"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { IN_FLIGHT_STATE, WENT_THROUGH_STATE } from "../../data/model"
import { nullifierOf } from "../../data/fixtures/session"
import {
	connectAztec,
	FIXTURE_PAGE,
	invalidations,
	labelRow,
	memoryStore,
	noteRow,
	renderApp,
	sections,
	signIn,
} from "../../test-utils/app"
import { shortHex } from "../../ui"
import { AFTER_SEND, RESENDS_EARLIER, UNCERTAIN_CHECK_ONLY } from "./Failure"
import { fromNote } from "./InFlight"
import { initialBridge } from "../../data/bridge-machine"
import { PIN_POLICY } from "../../data/adapters/discovery-pin"

afterEach(cleanup)

const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled
const reasonOf = (b: HTMLElement) => document.getElementById(b.getAttribute("aria-describedby") ?? "")?.textContent
const mainBridge = () => within(screen.getByTestId("bridge-main")).getByRole("button", { name: "Bridge to Aztec" })
/** Why the main Bridge to Aztec waits while the bridge screen holds a listed note's bridge. */
const HELD_NOTE = "A note listed here has a bridge on the bridge screen. Finish it there first."

/** The seeded approved note: 100 of the token under one label. */
const NOTE = 0x1001n
/** The title while the wallet has not answered the bridge's send. */
const WALLET_HAS_IT = "Your Ethereum wallet has the bridge"
/** A step's status on the single note's stepper. */
const stepStatus = (name: string) =>
	within(screen.getByRole("list", { name: "Bridge steps" }))
		.getByText(name)
		.closest("li")?.dataset.status
/** The Ethereum transaction mined; whether Aztec has a block past it yet depends on the blocks already advanced. */
const landed = () =>
	waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step), { timeout: 3_000 })

/**
 * Owner signed in, Aztec connected, the separate sender selected, 70 typed into the 100 note's bridge form.
 * `arm` runs just before the form opens, so a fault can reach its recipient check.
 */
async function openBridge(
	store = memoryStore(),
	patch?: (s: DataSource) => DataSource,
	arm?: (app: ReturnType<typeof renderApp>) => void,
	build?: NonNullable<Parameters<typeof renderApp>[0]>["build"],
) {
	const app = renderApp({ store, ...(patch ? { patch } : {}), ...(build ? { build } : {}) })
	await signIn(app.user)
	await connectAztec(app.user)
	act(() => app.control.selectL1Account("sender"))
	arm?.(app)
	await app.user.click(noteRow(NOTE).getByRole("button", { name: "Bridge to Aztec" }))
	await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
	return app
}

type App = Awaited<ReturnType<typeof openBridge>>

/** As `openBridge`, with the Aztec wallet sharing its second account too; the form bridges into the first. */
async function openSharing(patch: (s: DataSource) => DataSource) {
	const app = renderApp({ store: memoryStore(), patch })
	await signIn(app.user)
	act(() => app.control.shareSecondAccount())
	await app.user.click(screen.getByTestId("connect-button"))
	await app.user.click(await screen.findByTestId("wallet-option"))
	await app.user.click(await screen.findByTestId("emoji-confirm"))
	await waitFor(() => expect(screen.getAllByTestId("aztec-account")).toHaveLength(2))
	act(() => app.control.selectL1Account("sender"))
	await app.user.click(noteRow(NOTE).getByRole("button", { name: "Bridge to Aztec" }))
	await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
	return app
}

/** A session whose proofs, once `hold` is called, wait for `release`. */
function heldProof() {
	let gate: Promise<void> | null = null
	let release = () => {}
	const patch = sessionWith((session) => ({
		prove: async (a) => {
			await gate
			return session.prove(a)
		},
	}))
	return {
		patch,
		hold: () => {
			gate = new Promise((r) => {
				release = r
			})
		},
		release: () => release(),
	}
}

async function submit(app: App) {
	const button = () => within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
	await waitFor(() => expect(button().disabled).toBe(false))
	await app.user.click(button())
}

/** The fixture session with `over` laid on each one the page opens. */
const sessionWith =
	(over: (session: Session) => Partial<Session>) =>
	(s: DataSource): DataSource => ({
		...s,
		sessions: {
			...s.sessions,
			async open(a) {
				const session = await s.sessions.open(a)
				return { ...session, ...over(session) }
			},
		},
	})

/** What reached the session: the options of every `submit`, and how many proofs and journal reads. */
function submitsOf() {
	const seen = {
		options: [] as unknown[],
		proves: 0,
		reads: 0,
		patch: (s: DataSource): DataSource => ({
			...s,
			sessions: {
				...s.sessions,
				async open(a) {
					const session = await s.sessions.open(a)
					return {
						...session,
						prove: (attempt) => {
							seen.proves++
							return session.prove(attempt)
						},
						records: () => {
							seen.reads++
							return session.records()
						},
						submit: (p, attempt, on, o) => {
							seen.options.push(o)
							return session.submit(p, attempt, on, o)
						},
					}
				},
			},
		}),
	}
	return seen
}

/** Clicks Check again in `scope` and lets what it started settle: it reads the journal at least once. */
async function checkAgain(
	app: Pick<Awaited<ReturnType<typeof openBridge>>, "user">,
	seen: { reads: number },
	scope: Pick<typeof screen, "getByRole"> = screen,
) {
	const before = seen.reads
	await app.user.click(scope.getByRole("button", { name: "Check again" }))
	await waitFor(() => expect(seen.reads).toBeGreaterThan(before))
	await act(() => new Promise((r) => setTimeout(r, 20)))
}

/** A second page load over `store`, signed in as the owner with Aztec connected and the sender selected. */
async function reload(store: ReturnType<typeof memoryStore>, patch?: (s: DataSource) => DataSource) {
	const app = renderApp({ store, ...(patch ? { patch } : {}) })
	act(() => app.control.selectL1Account("owner"))
	await signIn(app.user)
	await connectAztec(app.user)
	act(() => app.control.selectL1Account("sender"))
	return app
}

const DEV = getAddress("0x00000000000000000000000000000000000000aa")
const OFFER = { name: "Send from the local dev account" } as const

/** A local-stack build whose dev account answers its check with `ready`, owner signed in and Aztec connected. */
async function demoApp(ready: () => Promise<void>) {
	const app = renderApp({ patch: (s) => ({ ...s, l1: { ...s.l1, demo: { address: DEV, ready } } }) })
	await signIn(app.user)
	await connectAztec(app.user)
	return app
}

async function openForm(app: Awaited<ReturnType<typeof demoApp>>) {
	await app.user.click(noteRow(NOTE).getByRole("button", { name: "Bridge to Aztec" }))
	await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
}

describe("a page that reads only, over bridges a page that sends left in the journal", () => {
	async function readOnly(store: ReturnType<typeof memoryStore>, patch?: (s: DataSource) => DataSource) {
		const app = renderApp({ store, build: { noExitCosigner: true }, ...(patch ? { patch } : {}) })
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		await connectAztec(app.user)
		act(() => app.control.selectL1Account("sender"))
		return app
	}

	// Fails if such a page closes Check again, which only reads, with the refusal of the sends, or leaves Send again open.
	test("keeps Check again open on an uncertain bridge, and it reads; Send again is closed with the page's reason", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		first.control.hangNext("send")
		await submit(first)
		await screen.findByText(WALLET_HAS_IT)
		first.unmount()
		const seen = submitsOf()
		const second = await readOnly(store, seen.patch)
		await waitFor(() => noteRow(NOTE).getByText("We can't see your transaction yet"))
		const again = noteRow(NOTE).getByRole<HTMLButtonElement>("button", { name: "Send again" })
		expect([again.disabled, reasonOf(again)]).toEqual([true, messageOf("READ_ONLY")])
		await waitFor(() => expect(noteRow(NOTE).getByRole<HTMLButtonElement>("button", { name: "Check again" }).disabled).toBe(false))
		await checkAgain(second, seen, noteRow(NOTE))
		expect([seen.proves, seen.options.length, second.control.state().sent.l1]).toEqual([0, 0, 0])
	})

	// Fails if such a page shows a resumed bridge's Claim on Aztec open, as if a wallet would be asked.
	test("closes a resumed bridge's Claim on Aztec with the page's reason", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		await submit(first)
		await landed()
		act(() => first.control.advance(6))
		await screen.findByText("Next, you")
		first.unmount()
		const second = await readOnly(store)
		await second.user.click(within(await screen.findByTestId("bridge-record")).getByRole("button", { name: "Open" }))
		const claim = await screen.findByRole<HTMLButtonElement>("button", { name: "Claim on Aztec" })
		expect([claim.disabled, reasonOf(claim)]).toEqual([true, messageOf("READ_ONLY")])
		expect(second.control.state().sent.aztec).toBe(0)
	})
})

describe("a page with no way back out of Aztec", () => {
	// Fails if a page that cannot send bridged funds lets the Ethereum spend start without saying so first, if a page
	// whose ragequit only a wallet that builds spend requests can make leaves that wallet, and the account it needs,
	// unsaid, or says it where the ragequit needs neither; or if a page whose wallet seals a withdrawal from a label says
	// the ragequit is the only way back.
	test.each([
		{ build: "exits", b: undefined, warns: [] as string[], send: true },
		{
			build: "a pin",
			b: { pin: PIN_POLICY },
			warns: ["can't send bridged funds or unshield them", "go back to Ethereum only by ragequit"],
			send: false,
		},
		{
			build: "a pin, with claims that publish an S1",
			b: { pin: PIN_POLICY, claimS1: true as const },
			warns: [
				"can't unshield bridged funds",
				"go back to Ethereum only from their label, by Withdraw to Ethereum or by ragequit, each of which needs",
				"a wallet that builds spend requests",
				"the account added to it for the bridge",
				"Sending privately needs the same.",
			],
			send: true,
		},
		{
			build: "a pin that refuses Send, with claims that publish an S1",
			b: {
				pin: PIN_POLICY && { ...PIN_POLICY, refused: { ...PIN_POLICY.refused, transferPrivate: "UNSIGNED_OUTPUTS" as const } },
				claimS1: true as const,
			},
			warns: [
				"can't send bridged funds or unshield them",
				"only from their label, by Withdraw to Ethereum or by ragequit",
				"a wallet that builds spend requests",
			],
			send: false,
		},
	])("on a page with $build, the form says before Bridge to Aztec what it can't do with the funds", async ({ b, warns, send }) => {
		await openBridge(memoryStore(), undefined, undefined, b)
		const warning = within(screen.getByTestId("bridge-form")).queryByTestId("no-way-back")
		expect(warning === null).toBe(warns.length === 0)
		for (const words of warns) expect(warning?.textContent).toContain(words)
		expect(/spend requests/.test(warning?.textContent ?? "")).toBe(warns.includes("a wallet that builds spend requests"))
		expect(/Sending privately/.test(warning?.textContent ?? "")).toBe(warns.includes("Sending privately needs the same."))
		// A pin leaves Send open only where its private send publishes an S1, through the wallet's seal.
		expect(/\bsend\b/.test(warning?.textContent ?? "")).toBe(!send)
	})
})

describe("the dev-account choice", () => {
	test("with no dev account to send from, the form says the sender needs ETH of its own, whoever is selected", async () => {
		const app = renderApp()
		await signIn(app.user)
		await connectAztec(app.user)
		await openForm(app)
		await screen.findByText(/sends the bridge's Ethereum transaction and pays its gas, so it needs its own ETH on/)
		act(() => app.control.selectL1Account("sender"))
		await waitFor(() => expect(screen.queryByText("Switch to a separate Ethereum account")).toBeNull())
		screen.getByText(/sends the bridge's Ethereum transaction and pays its gas, so it needs its own ETH on/)
	})

	test("a deposit after choosing the dev account still goes out from the owner's own wallet", async () => {
		const app = await demoApp(async () => {})
		await openForm(app)
		await app.user.click(screen.getByRole("button", OFFER))
		await screen.findByTestId("demo-sender")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await app.user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		const dialog = within(screen.getByTestId("deposit-dialog"))
		await app.user.type(dialog.getByLabelText("Amount (USDC)"), "100")
		await app.user.click(dialog.getByRole("button", { name: "Review" }))
		await app.user.click(await dialog.findByRole("button", { name: "Mint and deposit" }))
		await waitFor(() => expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("done"))
	})

	test("clears when the wallet switches account and on sign-out", async () => {
		const app = await demoApp(async () => {})
		await openForm(app)
		await app.user.click(screen.getByRole("button", OFFER))
		await screen.findByTestId("demo-sender")
		act(() => app.control.selectL1Account("sender"))
		await waitFor(() => expect(screen.queryByTestId("demo-sender")).toBeNull())
		act(() => app.control.selectL1Account("owner"))
		await app.user.click(await screen.findByRole("button", OFFER))
		await screen.findByTestId("demo-sender")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		await signIn(app.user)
		await openForm(app)
		await screen.findByRole("button", OFFER)
		expect(screen.queryByTestId("demo-sender")).toBeNull()
	})

	test("is not made by a check that answers after the form closed", async () => {
		let answer = () => {}
		const app = await demoApp(() => new Promise<void>((r) => (answer = r)))
		await openForm(app)
		await app.user.click(screen.getByRole("button", OFFER))
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await act(async () => answer())
		await openForm(app)
		await screen.findByRole("button", OFFER)
		expect(screen.queryByTestId("demo-sender")).toBeNull()
	})

	test("is not made by a check that answers after the account changed", async () => {
		let answer = () => {}
		const app = await demoApp(() => new Promise<void>((r) => (answer = r)))
		await openForm(app)
		await app.user.click(screen.getByRole("button", OFFER))
		act(() => app.control.selectL1Account("sender"))
		await act(async () => answer())
		act(() => app.control.selectL1Account("owner"))
		await screen.findByRole("button", OFFER)
		expect(screen.queryByTestId("demo-sender")).toBeNull()
	})
})

describe("the bridge screen", () => {
	test("with the owner selected, a local-stack build offers its dev account, and a bridge sends from it once its check passes", async () => {
		const checks = [() => Promise.reject(new BridgeFailure("DEPLOYMENT_MISMATCH")), () => Promise.resolve()]
		const attempts: Attempt[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: { ...s.l1, demo: { address: DEV, ready: () => (checks.shift() as () => Promise<void>)() } },
				sessions: {
					...s.sessions,
					open: async (a) => ({
						...(await s.sessions.open(a)),
						submit: (_p, attempt) => {
							attempts.push(attempt)
							return new Promise(() => {})
						},
					}),
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		await app.user.click(noteRow(NOTE).getByRole("button", { name: "Bridge to Aztec" }))
		await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
		const offer = () => screen.getByRole("button", { name: "Send from the local dev account" })
		await app.user.click(offer())
		await screen.findByText(messageOf("DEPLOYMENT_MISMATCH"))
		expect(screen.queryByTestId("demo-sender")).toBeNull()
		await app.user.click(offer())
		expect((await screen.findByTestId("demo-sender")).textContent).toContain(DEV)
		await submit(app)
		await waitFor(() => expect(attempts.map((a) => a.sender)).toEqual([DEV]))
	})

	test("bridges to claimed on the virtual clock, saying which root a re-proof followed", async () => {
		const app = await openBridge()
		app.control.reproveNext("ASP_ROOT_STALE")
		await submit(app)
		await screen.findByText("Mined: waiting for Aztec to include the message")
		screen.getByText("A root changed (allow list); proving again.")
		screen.getByText("Same label on both sides")
		act(() => app.control.advance(6))
		await screen.findByText("Next, you")
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec under the same label.")
		expect(app.control.state().bridges).toMatchObject([{ state: "claimed", amount: "70000000" }])
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 1 })
	})

	// Fails if a bridge step's end reads the posted lists: the allow list's reads keep the page's poll, so none of them
	// follows when the bridge was sent.
	test("a bridge's send ends with a refresh that leaves the allow list alone", async () => {
		const app = await openBridge()
		const count = invalidations()
		await submit(app)
		await landed()
		await waitFor(() => expect(count().all).toBeGreaterThan(0))
		expect(count().allowList).toBe(0)
	})

	// Fails if the page says it proves while Submit still reads the note's journal, which may end the attempt unproved.
	test("says it prepares the proof, then that it proves; a prove that hangs stops at 60 s of chain time with nothing sent, and Prove again recovers", async () => {
		const PROVING = "Proving. The page may pause for a few seconds; it loads the proving files first if they are not loaded yet."
		let journal: Promise<void> = Promise.resolve()
		let read = () => {}
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => {
					await journal
					return session.records()
				},
			})),
		)
		app.control.hangNext("prove")
		journal = new Promise((r) => (read = r))
		await submit(app)
		const proving = within(await screen.findByTestId("proving"))
		await waitFor(() => expect(proving.getAllByText("Preparing the proof")).toHaveLength(2))
		expect([proving.queryByText(PROVING), proving.queryByText("Proving in this browser")]).toEqual([null, null])
		await act(async () => read())
		await proving.findByText(PROVING)
		expect([proving.queryByText("Preparing the proof"), proving.queryByText("Proving in this browser") !== null]).toEqual([null, true])
		act(() => app.control.advance(5))
		await screen.findByText(messageOf("PROVE_TIMEOUT"))
		expect(app.control.state().sent.l1).toBe(0)
		await app.user.click(screen.getByRole("button", { name: "Prove again" }))
		await landed()
	})

	test("a revert says the note is unspent, and Prove again sends a new attempt", async () => {
		const app = await openBridge()
		app.control.failNext("send", "REVERTED")
		await submit(app)
		await screen.findByText(messageOf("REVERTED"))
		screen.getByText("Still in the pool")
		expect(screen.queryByText("Sent from the pool")).toBeNull()
		await app.user.click(screen.getByRole("button", { name: "Prove again" }))
		await landed()
		expect(app.control.state().sent.l1).toBe(2)
	})

	// Fails if a record the screen shows reverted holds its note: the note is unspent, and its row and the main button
	// start a new bridge of it.
	test("a bridge whose Check again reads it reverted leaves its note's row and the main bridge free", async () => {
		let reverted = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () =>
					(await session.records()).map((r) =>
						reverted && r.nullifier === nullifierOf(NOTE) ? { ...r, step: { error: "REVERTED" } } : r,
					),
			})),
		)
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		reverted = true
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText(messageOf("REVERTED"))
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByRole("button", { name: "Bridge to Aztec" }))
		expect(noteRow(NOTE).queryByText("Bridge in progress")).toBeNull()
		expect(reasonOf(mainBridge())).not.toBe(HELD_NOTE)
	})

	test("a wallet rejection sends nothing, drops the journal record, and Submit works again", async () => {
		const app = await openBridge()
		app.control.failNext("send", "REJECTED")
		await submit(app)
		await screen.findByText(messageOf("WALLET_REJECTED"))
		expect(app.control.state()).toMatchObject({ sent: { l1: 0 }, bridges: [] })
		await submit(app)
		await landed()
	})

	test("a preflight that fails offers Start again, which checks the recipient again and keeps a held account held, sending nothing", async () => {
		const app = renderApp()
		await signIn(app.user)
		await connectAztec(app.user)
		// A private send whose outcome the page could not read holds the Aztec account.
		app.control.failNext("transferPrivate", "UNCONFIRMED")
		await screen.findAllByTestId("label-row")
		await app.user.click(labelRow(LABELS.active).getByRole("button", { name: "Send from this label" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), `0x${"2d".repeat(32)}`)
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(pageMessageOf("TX_UNCONFIRMED", FIXTURE_PAGE))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		await waitFor(() => labelRow(LABELS.active).getAllByText(messageOf("TX_UNSETTLED")))
		const sent = app.control.state().sent

		act(() => app.control.selectL1Account("sender"))
		app.control.failNext("preflight", "RPC_FAILED")
		await app.user.click(noteRow(NOTE).getByRole("button", { name: "Bridge to Aztec" }))
		await screen.findByText(messageOf("RPC_FAILED"))
		expect(screen.queryByRole("button", { name: "Prove again" })).toBeNull()
		await app.user.click(screen.getByRole("button", { name: "Start again" }))
		await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
		const bridge = () => within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
		await waitFor(() => expect(bridge().disabled).toBe(false))
		expect(screen.queryByTestId("bridge-failure")).toBeNull()
		expect(app.control.state().sent).toEqual(sent)

		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => labelRow(LABELS.active).getAllByText(messageOf("TX_UNSETTLED")))
	})

	test("a Check again whose read fails leaves the UNCERTAIN stop and Send again on screen, and shows the failed read", async () => {
		let down = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: () => (down ? Promise.reject(new BridgeFailure("RPC_FAILED")) : session.records()),
			})),
		)
		app.control.failNext("submit", "UNCERTAIN")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		down = true
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText(messageOf("RPC_FAILED"))
		screen.getByText("We can't see your transaction yet")
		screen.getByText(UNCERTAIN_WORST_CASE)
		screen.getByRole("button", { name: "Send again" })
	})

	test("UNCERTAIN states the worst case; Check again answers from the journal with no submit, Send again sends with the override", async () => {
		const submits = submitsOf()
		const app = await openBridge(memoryStore(), submits.patch)
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		screen.getByText(UNCERTAIN_WORST_CASE)
		expect(screen.queryByText("Sent from the pool")).toBeNull()
		screen.getByText("May have left the pool")
		expect(screen.queryByRole("button", { name: "Prove again" })).toBeNull()
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText("We can't see your transaction yet")
		expect(submits.options).toEqual([undefined])
		expect(app.control.state().sent.l1).toBe(0)
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await landed()
		expect(submits.options.at(-1)).toEqual({ acceptUncertain: true })
	})

	// Fails if Send again on a stop about an earlier unconfirmed record sends the form's amount or Aztec account in place of
	// the record's, shows the form's beside it or leaves the screen on the form's amount, or if the stop does not say that
	// the earlier transaction, not the form, is what goes again: bridge-core repeats an uncertain attempt only at its own
	// intent, so any other send proves for nothing.
	test.each([
		["another amount into the same account", 70_005_000n, "aztec", "70.005"],
		["the same amount into another account", 70_000_000n, "aztec2", "70"],
	] as const)(
		"Send again on an earlier unconfirmed record at %s repeats that record, shown beside it and after",
		async (_, amount, who, shown) => {
			const earlier = { id: "earlier", nullifier: nullifierOf(NOTE), recipient: ACCOUNTS[who], amount, step: "submitted" } as const
			let journalled = false
			const proving = heldProof()
			const sent: Pick<Attempt, "amount" | "recipient">[] = []
			const app = await openSharing((s) =>
				proving.patch(
					sessionWith((session) => ({
						records: async () => [...(await session.records()), ...(journalled ? [earlier] : [])],
						submit: (p, a, on, o) => {
							sent.push({ amount: a.amount, recipient: a.recipient })
							return session.submit(p, a, on, o)
						},
					}))(s),
				),
			)
			// Another tab's attempt, journalled after this form opened.
			journalled = true
			await submit(app)
			await screen.findByText("We can't see your transaction yet")
			const form = within(screen.getByTestId("bridge-form"))
			expect(form.getAllByText("Into (Aztec)")[0]?.nextElementSibling?.textContent).toContain(shortHex(ACCOUNTS.aztec))
			screen.getByText(RESENDS_EARLIER)
			const facts = within(screen.getByTestId("resend-facts"))
			expect(facts.getByText("Amount").nextElementSibling?.textContent).toBe(`${shown}USDC`)
			expect(facts.getByText("Into (Aztec)").nextElementSibling?.textContent).toContain(shortHex(ACCOUNTS[who]))
			journalled = false
			proving.hold()
			await app.user.click(screen.getByRole("button", { name: "Send again" }))
			await waitFor(() => expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(`${shown} USDC to Aztec`))
			proving.release()
			await landed()
			expect(sent).toEqual([{ amount, recipient: ACCOUNTS[who] }])
			expect(app.control.state().bridges.map((b) => b.amount)).toEqual([amount.toString()])
		},
	)

	// Fails if Send again writes the earlier attempt into what the form froze: once it is refused, and Check again reads
	// that attempt reverted, the form would show, and Prove again send, the earlier amount in place of the one typed.
	test("a refused Send again of an earlier attempt leaves the form's own, which Prove again sends once that attempt reverted", async () => {
		const earlier = {
			id: "earlier",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec,
			amount: 70_005_000n,
			step: "submitted",
		} as const
		let now: "hidden" | "open" | "reverted" = "hidden"
		const seen = submitsOf()
		const sent: bigint[] = []
		const app = await openBridge(memoryStore(), (s) =>
			seen.patch(
				sessionWith((session) => ({
					records: async () => [
						...(await session.records()),
						...(now === "open" ? [earlier] : now === "reverted" ? [{ ...earlier, step: { error: "REVERTED" as const } }] : []),
					],
					submit: (p, a, on, o) => {
						sent.push(a.amount)
						return session.submit(p, a, on, o)
					},
				}))(s),
			),
		)
		now = "open"
		await submit(app)
		await screen.findByText(RESENDS_EARLIER)
		act(() => app.control.selectL1Account("owner"))
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await screen.findByText(/^Your wallet changed; nothing was sent\./)
		act(() => app.control.selectL1Account("sender"))
		expect(screen.getByLabelText<HTMLInputElement>(/Amount to bridge/).value).toBe("70")
		now = "reverted"
		await checkAgain(app, seen)
		await app.user.click(screen.getByRole("button", { name: "Prove again" }))
		await landed()
		expect(sent).toEqual([70_000_000n])
	})

	// Fails if a Send again of an earlier attempt whose own request may be out leaves a stop naming no attempt: the next
	// Send again would send the form's, which bridge-core refuses, where it must repeat the attempt that may be out.
	test("a Send again of an earlier attempt lost after its handoff stops on that attempt, which the next Send again repeats", async () => {
		const earlier = {
			id: "earlier",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec,
			amount: 70_005_000n,
			step: "submitted",
		} as const
		let journalled = false
		const sent: bigint[] = []
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => [...(await session.records()), ...(journalled ? [earlier] : [])],
				submit: (p, a, on, o) => {
					sent.push(a.amount)
					return session.submit(p, a, on, o)
				},
			})),
		)
		journalled = true
		await submit(app)
		await screen.findByText(RESENDS_EARLIER)
		journalled = false
		app.control.failNext("send", "LOST")
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await waitFor(() => expect(sent).toHaveLength(1))
		await screen.findByText(RESENDS_EARLIER)
		expect(within(screen.getByTestId("resend-facts")).getByText("Amount").nextElementSibling?.textContent).toBe("70.005USDC")
		// The screen says the amount that may be out, as its facts do, not the one typed.
		expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("70.005 USDC to Aztec")
		screen.getByText(/29\.995 stays in the pool under the same label\.$/)
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await landed()
		expect(sent).toEqual([70_005_000n, 70_005_000n])
	})

	// Fails if a Send again of an earlier attempt that stops before its handoff puts back a stop naming no attempt: with
	// its reading failed, the next Send again would send the form's, which bridge-core refuses.
	test("a Send again of an earlier attempt stopped before its handoff, its reading failed, puts back that attempt", async () => {
		const earlier = {
			id: "earlier",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec,
			amount: 70_005_000n,
			step: "submitted",
		} as const
		let journalled = false
		let failing = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => {
					if (failing) throw new BridgeFailure("RPC_FAILED")
					return [...(await session.records()), ...(journalled ? [earlier] : [])]
				},
			})),
		)
		journalled = true
		await submit(app)
		await screen.findByText(RESENDS_EARLIER)
		failing = true
		app.control.failNext("prove", "PROVE_FAILED")
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await screen.findByText(messageOf("PROVE_FAILED"))
		screen.getByText(RESENDS_EARLIER)
		expect(within(screen.getByTestId("resend-facts")).getByText("Amount").nextElementSibling?.textContent).toBe("70.005USDC")
	})

	// Fails if an UNCERTAIN that the send's own journal check gives before the wallet is asked names no earlier attempt:
	// another tab's, journalled after Submit's read, would then meet every Send again with the form's and stop it.
	test("an earlier attempt the send's own journal check meets is read at once, and Send again repeats it", async () => {
		const earlier = {
			id: "earlier",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec,
			amount: 70_005_000n,
			step: "submitted",
		} as const
		let journalled = false
		const sent: bigint[] = []
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => [...(await session.records()), ...(journalled ? [earlier] : [])],
				prove: async (a) => {
					const proved = await session.prove(a)
					journalled = true
					return proved
				},
				// As bridge-core's own check: an attempt of another intent in the journal refuses before the wallet is asked.
				submit: async (p, a, on, o) => {
					if (journalled && a.amount !== earlier.amount) throw new BridgeFailure("UNCERTAIN")
					sent.push(a.amount)
					return session.submit(p, a, on, o)
				},
			})),
		)
		await submit(app)
		await screen.findByText(RESENDS_EARLIER)
		expect(within(screen.getByTestId("resend-facts")).getByText("Amount").nextElementSibling?.textContent).toBe("70.005USDC")
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await landed()
		expect(sent).toEqual([70_005_000n])
	})

	// Fails if a stop from bridge-core's own journal check offers Send again before a reading names the attempt it met:
	// with that reading failed, a press would send the form's, which bridge-core refuses, again and again.
	test("an earlier attempt the send's own journal check meets, its reading failed, offers Check again alone until one names it", async () => {
		const earlier = {
			id: "earlier",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec,
			amount: 70_005_000n,
			step: "submitted",
		} as const
		let journalled = false
		let failing = false
		const sent: bigint[] = []
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => {
					if (failing) throw new BridgeFailure("RPC_FAILED")
					return [...(await session.records()), ...(journalled ? [earlier] : [])]
				},
				submit: async (p, a, on, o) => {
					if (!o?.acceptUncertain) {
						journalled = true
						failing = true
						throw new BridgeFailure("UNCERTAIN")
					}
					sent.push(a.amount)
					return session.submit(p, a, on, o)
				},
			})),
		)
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		await act(() => new Promise((r) => setTimeout(r, 20)))
		expect(screen.queryByRole("button", { name: "Send again" })).toBeNull()
		expect(screen.queryByText(UNCERTAIN_WORST_CASE)).toBeNull()
		screen.getByText(UNCERTAIN_CHECK_ONLY)
		// A Check again whose read fails too leaves it as it was, Check again still there to press.
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText(messageOf("RPC_FAILED"))
		expect(screen.queryByRole("button", { name: "Send again" })).toBeNull()
		failing = false
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText(RESENDS_EARLIER)
		expect(screen.queryByText(UNCERTAIN_CHECK_ONLY)).toBeNull()
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await landed()
		expect(sent).toEqual([70_005_000n])
	})

	// Fails if a stop that offers Check again alone drops the account of the attempt its Send again was pressed with: once
	// its reading failed and the journal no longer holds that attempt, Check again would look in the form's account.
	test("a Send again that bridge-core's journal check stops, its reading failed, still looks in that attempt's account", async () => {
		const earlier = {
			id: "earlier",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec2,
			amount: 70_000_000n,
			step: "submitted",
		} as const
		let now: "hidden" | "open" | "landed" = "hidden"
		let failing = false
		const seen = submitsOf()
		const app = await openSharing((s) =>
			seen.patch(
				sessionWith((session) => ({
					records: async () => {
						if (failing) throw new BridgeFailure("RPC_FAILED")
						return [...(await session.records()), ...(now === "open" ? [earlier] : [])]
					},
					recover: async (to) => [
						...(await session.recover(to)),
						...(now === "landed" && to === ACCOUNTS.aztec2 ? [{ ...earlier, step: "mined" as const }] : []),
					],
					notes: async () =>
						(await session.notes()).map((n) =>
							now === "landed" && n.commitment === NOTE ? { ...n, status: "spent" as const } : n,
						),
					submit: async () => {
						failing = true
						throw new BridgeFailure("UNCERTAIN")
					},
				}))(s),
			),
		)
		now = "open"
		await submit(app)
		await screen.findByText(RESENDS_EARLIER)
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await screen.findByText(UNCERTAIN_CHECK_ONLY)
		failing = false
		now = "landed"
		await checkAgain(app, seen)
		expect(screen.queryByText("This note was spent elsewhere")).toBeNull()
		expect(screen.getByTestId("bridge-failure").dataset.code).toBe("CLAIMABLE_UNREAD")
	})

	// Fails if Check again asks the chain for the form's Aztec account once the journal no longer holds the earlier
	// attempt: one into another account that went through would read as the note spent elsewhere, and close it.
	test("a Check again after the earlier attempt's record is gone looks for its bridge in that attempt's own account", async () => {
		const earlier = {
			id: "earlier",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec2,
			amount: 70_000_000n,
			step: "submitted",
		} as const
		let now: "hidden" | "open" | "landed" = "hidden"
		const seen = submitsOf()
		const app = await openSharing((s) =>
			seen.patch(
				sessionWith((session) => ({
					records: async () => [...(await session.records()), ...(now === "open" ? [earlier] : [])],
					recover: async (to) => [
						...(await session.recover(to)),
						...(now === "landed" && to === ACCOUNTS.aztec2 ? [{ ...earlier, step: "mined" as const }] : []),
					],
					notes: async () =>
						(await session.notes()).map((n) =>
							now === "landed" && n.commitment === NOTE ? { ...n, status: "spent" as const } : n,
						),
				}))(s),
			),
		)
		now = "open"
		await submit(app)
		await screen.findByText(RESENDS_EARLIER)
		now = "landed"
		await checkAgain(app, seen)
		// Found in that account: the bridge was sent, and the fixture chain, which never saw it, cannot say it is claimable.
		expect(screen.queryByText("This note was spent elsewhere")).toBeNull()
		expect(screen.getByTestId("bridge-failure").dataset.code).toBe("CLAIMABLE_UNREAD")
	})

	// Fails if a Check again that reads the earlier attempt closed or gone keeps its amount on the stop, or if a send
	// after it repeats that attempt: the stop it was taken for is gone, so the form's own amount goes. Reverted, the
	// record's own stop shows what Prove again binds; gone, the note's stop is this page's own, beside the form.
	test.each([
		["reverted, the note unspent", "reverted", "Prove again", "70USDC"],
		["gone from the journal", "gone", "Send again", null],
	] as const)(
		"a Check again that reads the earlier attempt %s drops its amount, and the next send is the form's",
		async (_, then, button, binds) => {
			const earlier = {
				id: "earlier",
				nullifier: nullifierOf(NOTE),
				recipient: ACCOUNTS.aztec,
				amount: 70_005_000n,
				step: "submitted",
			} as const
			let now: "hidden" | "open" | "reverted" | "gone" = "hidden"
			const seen = submitsOf()
			const sent: bigint[] = []
			const app = await openBridge(memoryStore(), (s) =>
				seen.patch(
					sessionWith((session) => ({
						records: async () => [
							...(await session.records()),
							...(now === "open"
								? [earlier]
								: now === "reverted"
									? [{ ...earlier, step: { error: "REVERTED" as const } }]
									: []),
						],
						submit: (p, a, on, o) => {
							sent.push(a.amount)
							return session.submit(p, a, on, o)
						},
					}))(s),
				),
			)
			now = "open"
			await submit(app)
			await screen.findByText("We can't see your transaction yet")
			screen.getByTestId("resend-facts")
			now = then
			await checkAgain(app, seen)
			expect(screen.queryByText(RESENDS_EARLIER)).toBeNull()
			const facts = screen.queryByTestId("resend-facts")
			expect(facts && within(facts).getByText("Amount").nextElementSibling?.textContent).toBe(binds)
			await app.user.click(screen.getByRole("button", { name: button }))
			await landed()
			expect(sent).toEqual([70_000_000n])
		},
	)

	test("a reload with an unanswered Ethereum wallet and no hash shows UNCERTAIN on the note, and Send again bridges it", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		first.control.hangNext("send")
		await submit(first)
		await screen.findByText(WALLET_HAS_IT)
		first.unmount()

		const second = await reload(store)
		await waitFor(() => noteRow(NOTE).getByText("We can't see your transaction yet"))
		noteRow(NOTE).getByText(UNCERTAIN_WORST_CASE)
		noteRow(NOTE).getByRole("button", { name: "Check again" })
		expect(noteRow(NOTE).queryByRole("button", { name: "Bridge to Aztec" })).toBeNull()
		await waitFor(() => expect(noteRow(NOTE).getByRole<HTMLButtonElement>("button", { name: "Send again" }).disabled).toBe(false))
		await second.user.click(noteRow(NOTE).getByRole("button", { name: "Send again" }))
		await landed()
		expect(second.control.state().sent.l1).toBe(1)
	})

	test("beside a reloaded unconfirmed note's Send again, the exact amount, the sender and the Aztec account it resends to", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		const field = screen.getByLabelText(/Amount to bridge/)
		await first.user.clear(field)
		await first.user.type(field, "70.005")
		first.control.hangNext("send")
		await submit(first)
		await screen.findByText(WALLET_HAS_IT)
		first.unmount()

		const second = await reload(store)
		await waitFor(() => noteRow(NOTE).getByText("We can't see your transaction yet"))
		const value = (term: string) => noteRow(NOTE).getByText(term).nextElementSibling?.textContent
		expect([value("Sends again"), value("Sent from (Ethereum)"), value("Into (Aztec)")]).toEqual([
			"70.005USDC",
			shortHex(ACCOUNTS.sender),
			expect.stringContaining(shortHex(ACCOUNTS.aztec)),
		])
		await waitFor(() => expect(noteRow(NOTE).getByRole<HTMLButtonElement>("button", { name: "Send again" }).disabled).toBe(false))
		await second.user.click(noteRow(NOTE).getByRole("button", { name: "Send again" }))
		await landed()
		expect(second.control.state().bridges.map((b) => b.amount)).toEqual(["70005000"])
	})

	test("Check again after a lost send reads the journal and the chain before proving, so a failing prover cannot hide it", async () => {
		const submits = submitsOf()
		const app = await openBridge(memoryStore(), submits.patch)
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		app.control.failNext("prove", "PROVE_FAILED")
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText("We can't see your transaction yet")
		expect(screen.queryByText(messageOf("PROVE_FAILED"))).toBeNull()
		expect(submits.options).toEqual([undefined])
		// The prove fault is still armed: Send again is the first to prove.
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await screen.findByText(messageOf("PROVE_FAILED"))
	})

	test("Check again only reads: with the journal cleared in another tab, it proves and sends nothing and still shows UNCERTAIN", async () => {
		const seen = submitsOf()
		const app = await openBridge(memoryStore(), seen.patch)
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		await app.source.sessions.forget()
		await checkAgain(app, seen)
		expect([seen.proves, seen.options.length, app.control.state().sent.l1]).toEqual([1, 1, 0])
		screen.getByText("We can't see your transaction yet")
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await landed()
		expect(seen.options.at(-1)).toEqual({ acceptUncertain: true })
	})

	test("Check again on a reloaded note only reads, even once the journal is cleared in another tab", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		first.control.hangNext("send")
		await submit(first)
		await screen.findByText(WALLET_HAS_IT)
		first.unmount()

		const seen = submitsOf()
		const second = await reload(store, seen.patch)
		await waitFor(() => noteRow(NOTE).getByText("We can't see your transaction yet"))
		await second.source.sessions.forget()
		await checkAgain(second, seen, noteRow(NOTE))
		expect([seen.proves, seen.options.length, second.control.state().sent.l1]).toEqual([0, 0, 0])
		await screen.findByText("We can't see your transaction yet")
	})

	test("a resend that reverts leaves the earlier unconfirmed send on the note, with its controls", async () => {
		const app = await openBridge()
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		app.control.failNext("send", "REVERTED")
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await screen.findByText(messageOf("REVERTED"))
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText("We can't see your transaction yet"))
		noteRow(NOTE).getByRole("button", { name: "Check again" })
		noteRow(NOTE).getByRole("button", { name: "Send again" })
	})

	test.each(["DROPPED", "UNCONFIRMED"])(
		"a claim that ends %s, reopened after another bridge, still shows pending with no Claim button",
		async (fault) => {
			const app = await openBridge()
			await submit(app)
			await landed()
			act(() => app.control.advance(6))
			await screen.findByText("Next, you")
			app.control.failNext("claim", fault)
			await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
			await screen.findByText("Aztec has not included the claim yet")
			await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
			const [change] = await screen.findAllByRole("button", { name: "Bridge to Aztec" })
			await app.user.click(change as HTMLElement)
			await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
			await app.user.click(within(await screen.findByTestId("bridge-record")).getByRole("button", { name: "Open" }))
			await screen.findByText("Aztec has not included the claim yet")
			expect(screen.queryByRole("button", { name: "Claim on Aztec" })).toBeNull()
		},
	)

	test("this page's own send waiting on the wallet shows on Balances as in progress with no action, and keeps its screen", async () => {
		const app = await openBridge()
		app.control.hangNext("send")
		await submit(app)
		// Nothing says it was sent while the wallet has not answered.
		await screen.findByText(WALLET_HAS_IT)
		screen.getByText("Leaving the pool")
		expect(screen.queryByText(/^Sent/)).toBeNull()
		expect(stepStatus("Submitted")).toBe("current")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText("Bridge in progress"))
		expect(noteRow(NOTE).queryByText("We can't see your transaction yet")).toBeNull()
		expect(noteRow(NOTE).queryAllByRole("button")).toEqual([])
		await app.user.click(sections().getByRole("button", { name: "Bridge" }))
		screen.getByText(WALLET_HAS_IT)
	})

	test("a send still waiting on the wallet across a sign-out and back stays in progress, and nothing more is sent", async () => {
		const app = await openBridge()
		app.control.hangNext("send")
		await submit(app)
		await screen.findByText(WALLET_HAS_IT)
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		act(() => app.control.selectL1Account("sender"))
		await waitFor(() => noteRow(NOTE).getByText("Bridge in progress"))
		expect(noteRow(NOTE).queryAllByRole("button")).toEqual([])
		expect(app.control.state().sent.l1).toBe(0)
	})

	test("while the bridge's wallet request is unanswered, opening an earlier bridge is refused with a reason", async () => {
		const app = await openBridge()
		await submit(app)
		await landed()
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const [change] = await screen.findAllByRole("button", { name: "Bridge to Aztec" })
		await app.user.click(change as HTMLElement)
		await app.user.type(screen.getByLabelText(/Amount to bridge/), "10")
		app.control.hangNext("send")
		await submit(app)
		await screen.findByText(WALLET_HAS_IT)
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const open = within(await screen.findByTestId("bridge-record")).getByRole<HTMLButtonElement>("button", { name: "Open" })
		expect(open.disabled).toBe(true)
		expect(document.getElementById(open.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
			"Your Ethereum wallet has not answered the bridge in progress yet.",
		)
		await app.user.click(sections().getByRole("button", { name: "Bridge" }))
		screen.getByText(WALLET_HAS_IT)
	})

	test("a send pending at the RPC shows its hash on the bridge screen while it waits, with no send offered", async () => {
		const app = await openBridge()
		app.control.failNext("send", "PENDING")
		await submit(app)
		await screen.findByText("Sent: waiting for the Ethereum transaction to be mined")
		await waitFor(() => {
			const hash = app.control.state().bridges[0]?.l1TxHash
			expect(hash).toBeDefined()
			expect(within(screen.getByTestId("bridge-screen")).getByTestId("pending-tx").textContent).toBe(hash)
		})
		for (const name of ["Send again", "Prove again", "Check again"]) expect(screen.queryByRole("button", { name })).toBeNull()
		// Until its receipt, the transaction has not taken the note.
		screen.getByText("Leaving the pool")
		expect(screen.queryByText("Sent from the pool")).toBeNull()
	})

	test("a bridge from the dev account, before it answers, asks no one to approve it", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: { ...s.l1, demo: { address: DEV, ready: async () => {} } },
				sessions: {
					...s.sessions,
					open: async (a) => ({
						...(await s.sessions.open(a)),
						submit: (_p, _a, hooks) => {
							hooks.handoff()
							return new Promise(() => {})
						},
					}),
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		await openForm(app)
		await app.user.click(screen.getByRole("button", OFFER))
		await screen.findByTestId("demo-sender")
		await submit(app)
		await screen.findByText("The local dev account is sending the bridge")
		expect(screen.queryByText(WALLET_HAS_IT)).toBeNull()
		expect(screen.queryByText(/Approve or decline/)).toBeNull()
	})

	// Fails if a bridge the local dev account sends says the user's wallet will ask, before it is sent, or promises a
	// send that the run may still skip.
	test.each([
		["while it proves", "prove", "Nothing is sent until the proof is ready and the local dev account sends it."],
		["once its proof is made", "handoff", "Any transaction this run still sends comes from the local dev account."],
	] as const)("a bridge from the dev account says who sends it, %s", async (_when, hold, said) => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: { ...s.l1, demo: { address: DEV, ready: async () => {} } },
				sessions: {
					...s.sessions,
					open: async (a) => ({ ...(await s.sessions.open(a)), submit: () => new Promise(() => {}) }),
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		await openForm(app)
		await app.user.click(screen.getByRole("button", OFFER))
		await screen.findByTestId("demo-sender")
		if (hold === "prove") app.control.hangNext("prove")
		await submit(app)
		await screen.findByText(said)
		expect(screen.queryByText(/your Ethereum wallet/i)).toBeNull()
	})

	// Fails if the caption once the proof is made promises a send that core skips when the chain shows the note bridged.
	test("a bridge with its proof made promises no send, only the wallet's approval of any", async () => {
		const app = await openBridge(
			memoryStore(),
			sessionWith(() => ({ submit: () => new Promise(() => {}) })),
		)
		await submit(app)
		await screen.findByText("Any transaction this run still sends needs your Ethereum wallet's approval.")
	})

	test("a record whose transaction is pending at the RPC shows IN_FLIGHT with its hash and offers no send", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		first.control.failNext("send", "PENDING")
		await submit(first)
		await screen.findByText("Sent: waiting for the Ethereum transaction to be mined")
		const hash = first.control.state().bridges[0]?.l1TxHash
		first.unmount()

		await reload(store)
		await waitFor(() => noteRow(NOTE).getByText("Waiting for your Ethereum transaction"))
		expect(noteRow(NOTE).getByTestId("pending-tx").textContent).toBe(hash)
		expect(noteRow(NOTE).queryAllByRole("button")).toEqual([])
	})

	test("a record read as gone through, unread, says so in its note row with its hash, and offers no send", async () => {
		const hash = `0x${"cd".repeat(32)}` as const
		const step = { error: "MINED_UNREAD" }
		const record = { id: "unread", nullifier: nullifierOf(NOTE), recipient: ACCOUNTS.aztec, amount: 70n, l1TxHash: hash, step }
		await reload(
			memoryStore(),
			sessionWith(() => ({ records: async () => [record] })),
		)
		await waitFor(() => noteRow(NOTE).getByText(messageOf("MINED_UNREAD")))
		expect(noteRow(NOTE).getByTestId("pending-tx").textContent).toBe(hash)
		expect(noteRow(NOTE).queryAllByRole("button")).toEqual([])
	})

	test("a bridge that went through unread names its transaction on its stop and offers no send", async () => {
		const hash = `0x${"cd".repeat(32)}` as const
		const app = await openBridge(
			memoryStore(),
			sessionWith(() => ({
				submit: async () => {
					throw new BridgeFailure("MINED_UNREAD", { l1TxHash: hash })
				},
			})),
		)
		await submit(app)
		const stop = within(await screen.findByRole("alert"))
		stop.getByText(messageOf("MINED_UNREAD"))
		stop.getByText(hash)
		for (const name of ["Send again", "Prove again", "Try again"]) expect(stop.queryByRole("button", { name })).toBeNull()
	})

	test("a note whose bridge went through stays held on its row through a pool reading that cannot see the transaction, also after a sign-out and back", async () => {
		const hash = `0x${"cd".repeat(32)}` as const
		const lagging = {
			id: "lag",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec,
			amount: 70n,
			l1TxHash: hash,
			step: "submitted" as const,
		}
		let sent = false
		const app = await openBridge(
			memoryStore(),
			sessionWith(() => ({
				submit: async () => {
					sent = true
					throw new BridgeFailure("MINED_UNREAD", { l1TxHash: hash })
				},
				records: async () => (sent ? [lagging] : []),
				recover: async () => [],
				l1TxState: async () => "unknown" as const,
			})),
		)
		await submit(app)
		await screen.findByRole("alert")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const held = async () => {
			await waitFor(() => noteRow(NOTE).getByText(messageOf("MINED_UNREAD")))
			expect(noteRow(NOTE).getByTestId("pending-tx").textContent).toBe(hash)
			expect(noteRow(NOTE).queryByRole("button", { name: "Send again" })).toBeNull()
		}
		await held()
		// A sign-out and back without a reload starts a new session, which holds the note still.
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		act(() => app.control.selectL1Account("sender"))
		await held()
	})

	test("a mined bridge whose journal was forgotten comes back from the chain for the connected account", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		await submit(first)
		await landed()
		await first.source.sessions.forget()
		first.unmount()

		await reload(store)
		await screen.findByTestId("bridge-record")
	})
})

describe("stops and blocks", () => {
	const shown = () => within(screen.getByRole("alert"))

	/** What the callout shows: its title, the code's sentence, and the one next step its offer allows (null: none). */
	async function expectStop(code: UiCode, title: string, button: string | null) {
		const line = await screen.findByTestId("bridge-failure")
		expect(line.dataset.code).toBe(code)
		expect(line.textContent).toBe(pageMessageOf(code, FIXTURE_PAGE))
		shown().getByText(title)
		expect(shown().queryByText(UNCERTAIN_WORST_CASE)).toBeNull()
		expect(
			shown()
				.queryAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(button === null ? [] : [button])
	}

	test.each([
		["RECIPIENT_NOT_IN_WALLET", "Start again"],
		["FEE_PATH_FAILED", "Start again"],
		["SPONSOR_SHORT", "Start again"],
	] as const)("a preflight that ends %s offers %s and sends nothing", async (code, button) => {
		const app = renderApp()
		await signIn(app.user)
		await connectAztec(app.user)
		act(() => app.control.selectL1Account("sender"))
		app.control.failNext("preflight", code)
		await app.user.click(noteRow(NOTE).getByRole("button", { name: "Bridge to Aztec" }))
		await expectStop(code, "The bridge stopped", button)
		expect(app.control.state().sent).toEqual({ l1: 0, aztec: 0 })
	})

	test.each(
		(
			[
				["prove", "NOTE_NOT_FOUND", "The bridge stopped", "Prove again"],
				["submit", "STALE", "The bridge stopped", "Prove again"],
				["submit", "SIMULATION_REVERTED", "The bridge stopped", "Prove again"],
				["submit", "SPEND_MISMATCH", "The bridge stopped", "Prove again"],
				["submit", "PREFLIGHT_REQUIRED", "The bridge stopped", "Prove again"],
				["submit", "SENDER_IS_OWNER", "The bridge stopped", "Try again"],
				["submit", "CHAIN_MISMATCH", "The bridge stopped", "Try again"],
				["submit", "CONSUMED_ELSEWHERE", "This note was spent elsewhere", null],
			] as const
		)
			// The fourth column names the next step in the title only, where no button reads as "no next step".
			.map(([op, code, title, button]) => [op, code, title, button ?? "no next step", button] as const),
	)("a %s that ends %s is titled %s, offers %s and sends nothing", async (op, code, title, _next, button) => {
		const app = await openBridge()
		app.control.failNext(op, code)
		await submit(app)
		await expectStop(code, title, button)
		expect(app.control.state().sent).toEqual({ l1: 0, aztec: 0 })
	})

	// Fails if a stop on a note the pool shows neither unspent nor spent says where the note is, offers a send, or closes
	// the note: the page does not know, and once a reading shows it unspent again, Send again goes.
	test("a Check again on a note read exiting stops as not known yet, Check again only, and leaves the note open", async () => {
		let exiting = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				notes: async () =>
					(await session.notes()).map((n) => (exiting && n.commitment === NOTE ? { ...n, status: "exiting" as const } : n)),
			})),
		)
		app.control.failNext("submit", "UNCERTAIN")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		exiting = true
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		const alert = within(await screen.findByRole("alert"))
		await waitFor(() => alert.getByText("This note's state is not known yet"))
		alert.getByText(messageOf("NOTE_UNREAD"))
		expect(screen.queryByRole("button", { name: "Send again" })).toBeNull()
		exiting = false
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText("We can't see your transaction yet")
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await landed()
	})

	// Fails if a stop after the handoff whose code says nothing of the note reads it sent before a receipt said so.
	test.each([
		["submitted", "May have left the pool"],
		["mined", "Sent from the pool"],
	] as const)("a stop at %s whose code names no note state shows the note as %s", (during, caption) => {
		const failure = { code: "CLAIMABLE_UNREAD", during, offer: "check", afterSend: true } as const
		const m = {
			...initialBridge,
			step: { error: "CLAIMABLE_UNREAD" },
			phase: "failed",
			failure,
			l1TxHash: `0x${"ab".repeat(32)}`,
		} as const
		expect(fromNote(m)).toBe(caption)
	})

	test.each([
		["STALE", "Still in the pool"],
		["SIMULATION_REVERTED", "Still in the pool"],
		["CONSUMED_ELSEWHERE", "Spent elsewhere"],
	] as const)("a submit that ends %s before the wallet is asked shows the note as %s", async (code, caption) => {
		const app = await openBridge()
		app.control.failNext("submit", code)
		await submit(app)
		await screen.findByText(caption)
		expect(screen.queryByText("Sent from the pool")).toBeNull()
	})

	async function claimable(patch?: (s: DataSource) => DataSource) {
		const app = await openBridge(memoryStore(), patch)
		await submit(app)
		await landed()
		act(() => app.control.advance(6))
		await screen.findByText("Next, you")
		return app
	}

	test("a claim that reverts says so with its reason, and Claim again claims", async () => {
		const app = await claimable()
		app.control.failNext("claim", "REVERTED")
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await expectStop("CLAIM_REVERTED", "The claim reverted", "Claim again")
		await app.user.click(shown().getByRole("button", { name: "Claim again" }))
		await screen.findByText("The funds are on Aztec under the same label.")
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 2 })
	})

	test("a claim that fails before the wallet is asked is CLAIM_FAILED, and Claim again claims", async () => {
		let failing = true
		const app = await claimable((s) => ({
			...s,
			sessions: {
				...s.sessions,
				async open(a) {
					const session = await s.sessions.open(a)
					return {
						...session,
						claim: (id, on, checked) => {
							if (!failing) return session.claim(id, on, checked)
							failing = false
							return Promise.reject(new Error("no node"))
						},
					}
				},
			},
		}))
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await expectStop("CLAIM_FAILED", "The bridge stopped", "Claim again")
		expect(app.control.state().sent.aztec).toBe(0)
		await app.user.click(shown().getByRole("button", { name: "Claim again" }))
		await screen.findByText("The funds are on Aztec under the same label.")
	})

	test("a claim the wallet declines says so, sends nothing and keeps Claim on Aztec, which then claims", async () => {
		const app = await claimable()
		app.control.failNext("claim", "REJECTED")
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The wallet declined the claim. Claim again when you are ready.")
		expect(app.control.state().sent.aztec).toBe(0)
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec under the same label.")
	})

	test("while a claim is out, Home's sends wait with the claim's reason and open once it settles", async () => {
		let settle = () => {}
		const app = await claimable(
			sessionWith((session) => ({
				claim: (id, on, checked) =>
					new Promise<Sent>((resolve, reject) => {
						settle = () => void session.claim(id, on, checked).then(resolve, reject)
					}),
			})),
		)
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("Approve the claim in your Aztec wallet")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const row = () => labelRow(LABELS.active)
		const closed = () => ["Send from this label", "Unshield"].map((name) => disabled(row().getByRole("button", { name })))
		await waitFor(() => row().getAllByText(messageOf("CLAIM_BUSY")))
		expect(closed()).toEqual([true, true])
		await act(async () => settle())
		await waitFor(() => expect(closed()).toEqual([false, false]))
		expect(app.control.state().sent.aztec).toBe(1)
	})

	test("while a send from Home is out, the claim waits with its reason, and claims once the send settles", async () => {
		let settle = () => {}
		const app = await claimable((s) => ({
			...s,
			aztec: {
				...s.aztec,
				unshield: (_from, _a, on) => {
					on.handoff()
					return new Promise<Sent>((resolve) => {
						settle = () => resolve({ txHash: `0x${"5e".repeat(32)}`, status: "success" })
					})
				},
			},
		}))
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await app.user.click(labelRow(LABELS.active).getByRole("button", { name: "Unshield" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await app.user.click(await dialog.findByRole("button", { name: "Close" }))
		await app.user.click(sections().getByRole("button", { name: "Bridge" }))
		const claim = () => screen.getByRole<HTMLButtonElement>("button", { name: "Claim on Aztec" })
		expect(claim().disabled).toBe(true)
		within(screen.getByTestId("bridge-screen")).getByText(messageOf("TX_BUSY"))
		await act(async () => settle())
		await waitFor(() => expect(claim().disabled).toBe(false), { timeout: 5_000 })
		await app.user.click(claim())
		await screen.findByText("The funds are on Aztec under the same label.")
	})

	test("the form stays closed with the chain's reason while the wallet is on another chain, and bridges once it is back", async () => {
		const app = await openBridge()
		const form = () => within(screen.getByTestId("bridge-form"))
		act(() => app.control.setL1Chain(1))
		await waitFor(() => expect(form().getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" }).disabled).toBe(true))
		form().getByText(messageOf("CHAIN_MISMATCH"))
		await app.user.click(screen.getByRole("button", { name: "Switch to the local chain (31337)" }))
		await waitFor(() => expect(screen.queryByTestId("switch-network")).toBeNull())
		await submit(app)
		await landed()
	})

	test("a claim on another chain offers the switch beside its refusal, and claims once the wallet is back", async () => {
		const app = await claimable()
		act(() => app.control.setL1Chain(1))
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText(messageOf("CHAIN_MISMATCH"), { exact: false })
		await app.user.click(screen.getByRole("button", { name: "Switch to the local chain (31337)" }))
		await waitFor(() => expect(screen.queryByTestId("switch-network")).toBeNull())
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec under the same label.")
	})

	describe("an Aztec wallet that disconnects", () => {
		/** The fixture session with `op` held until `release`. */
		function held(op: "submit" | "waitClaimable" | "claim") {
			let open = () => {}
			const gate = new Promise<void>((r) => {
				open = r
			})
			const patch = (s: DataSource): DataSource => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						const real = session[op] as (...args: unknown[]) => Promise<unknown>
						const later = async (...args: unknown[]) => {
							await gate
							return real.apply(session, args)
						}
						return { ...session, [op]: later } as Session
					},
				},
			})
			return { patch, release: () => act(async () => open()) }
		}
		const lastNotice = async () => (await screen.findAllByRole("listitem")).at(-1)?.textContent

		test("keeps the form's Bridge closed with the connect sentence, not a refusal", async () => {
			const app = await openBridge()
			act(() => app.control.disconnectAztec())
			const bridge = () =>
				within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
			await waitFor(() => expect(bridge().disabled).toBe(true))
			expect(document.getElementById(bridge().getAttribute("aria-describedby") ?? "")?.textContent).toBe(
				messageOf("AZTEC_NOT_CONNECTED"),
			)
		})

		test("before the send's handoff, stops as a changed wallet with nothing sent", async () => {
			const { patch, release } = held("submit")
			const app = await openBridge(memoryStore(), patch)
			await submit(app)
			await screen.findByText(/Checking the proof against the chain/)
			act(() => app.control.disconnectAztec())
			// The run stops before its handoff: until then the caption promises no send, only the wallet's say over any.
			screen.getByText("Any transaction this run still sends needs your Ethereum wallet's approval.")
			await release()
			await expectStop("CONTEXT_CHANGED", "Your wallet changed", "Start again")
			expect(app.control.state().sent).toEqual({ l1: 0, aztec: 0 })
		})

		test.each([
			["during the wait for Aztec", true],
			["once the claim is ready", false],
		])("%s, then Claim, says to connect the wallet and sends nothing", async (_when, inWait) => {
			const { patch, release } = held("waitClaimable")
			const app = await openBridge(memoryStore(), patch)
			await submit(app)
			await landed()
			if (inWait) act(() => app.control.disconnectAztec())
			act(() => app.control.advance(6))
			await release()
			await screen.findByText("Next, you")
			if (!inWait) act(() => app.control.disconnectAztec())
			await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
			expect(await lastNotice()).toBe(messageOf("AZTEC_NOT_CONNECTED"))
			expect(app.control.state().sent.aztec).toBe(0)
		})

		test("before the claim's handoff, stops as a changed wallet, offers Claim again and sends nothing", async () => {
			const { patch, release } = held("claim")
			const app = await claimable(patch)
			await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
			await screen.findByText(/Approve the claim in your Aztec wallet/)
			act(() => app.control.disconnectAztec())
			await release()
			await expectStop("CONTEXT_CHANGED", "Your wallet changed", "Claim again")
			expect(app.control.state().sent.aztec).toBe(0)
		})
	})

	describe("the form's reasons", () => {
		const amount = () => screen.getByLabelText(/Amount to bridge/)
		type Step = ((app: App, lock: () => void) => unknown) | undefined
		// A missing or invalid amount is the button's own prompt; every other block is a reason under it.
		// `busy`: a wait, said beside the page's busy mark and tied to the closed button.
		const rows: [branch: string, arm: ((app: App) => void) | undefined, after: Step, button: string, text: string, busy?: true][] = [
			["a wallet that shares no account", undefined, (_, lock) => act(lock), "Bridge to Aztec", messageOf("NO_SENDER")],
			["no amount", undefined, (app) => app.user.clear(amount()), "Enter an amount", "Enter an amount"],
			[
				"an amount over the note",
				undefined,
				async (app) => {
					await app.user.clear(amount())
					await app.user.type(amount(), "200")
				},
				"Enter a valid amount",
				messageOf("AMOUNT_INVALID"),
			],
			[
				"the recipient check running",
				(app) => app.control.hangNext("preflight"),
				undefined,
				"Bridge to Aztec",
				"Checking the recipient…",
				true,
			],
			[
				"the proving files loading",
				(app) => app.control.hangNext("warmUp"),
				undefined,
				"Bridge to Aztec",
				"Loading the proving files; the first time this can take a minute or two…",
				true,
			],
		]
		test.each(rows)("keeps Bridge closed with %s", async (_branch, arm, after, button, text, busy) => {
			// A locked wallet tells the page it shares no account.
			const listeners: ((a: Address[]) => void)[] = []
			const lockable = (s: DataSource): DataSource => ({
				...s,
				l1: {
					...s.l1,
					onAccountsChanged: (f) => {
						listeners.push(f)
						return s.l1.onAccountsChanged(f)
					},
				},
			})
			const app = await openBridge(memoryStore(), lockable, arm)
			await after?.(app, () => {
				for (const f of listeners) f([])
			})
			const form = within(screen.getByTestId("bridge-form"))
			await waitFor(() => expect(form.getByRole<HTMLButtonElement>("button", { name: button }).disabled).toBe(true))
			const reason = await form.findByText(text)
			if (busy) {
				expect(form.getByRole("button", { name: button }).getAttribute("aria-describedby")).toBe(reason.id)
				expect(reason.closest('[role="status"]')?.querySelector(".animate-spin")).toBeInstanceOf(Element)
			}
		})
	})

	test.each([
		[
			"prepared",
			"Checking the proof against the chain",
			async () =>
				submit(
					await openBridge(
						memoryStore(),
						sessionWith(() => ({ submit: () => new Promise<never>(() => {}) })),
					),
				),
		],
		[
			"claiming",
			"Approve the claim in your Aztec wallet",
			async () => {
				const app = await claimable()
				app.control.hangNext("claim")
				await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
			},
		],
	] as const)("the %s step says %s, beside the safe-to-close line", async (_step, title, reach) => {
		await reach()
		await screen.findByText(title)
		screen.getByText(/^Safe to close this tab/)
	})

	test("the safe-to-close line gives way to Back to balances once the bridge is claimed", async () => {
		const app = await claimable()
		screen.getByText(/^Safe to close this tab/)
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec under the same label.")
		expect(screen.queryByText(/^Safe to close this tab/)).toBeNull()
	})

	test.each([
		[
			"a wait for Aztec refused by the deployment check, after the bridge was sent,",
			"DEPLOYMENT_MISMATCH",
			"Your bridge was sent",
			"Check again",
			true,
			sessionWith(() => ({ waitClaimable: () => Promise.reject(new BridgeFailure("DEPLOYMENT_MISMATCH")) })),
		],
		[
			"a record whose step is an error other than a revert",
			"UNKNOWN",
			"The bridge stopped",
			null,
			false,
			sessionWith((session) => ({
				submit: async (p, a, on, o) => ({ ...(await session.submit(p, a, on, o)), step: { error: "DROPPED" } }),
			})),
		],
	] as const)("%s stops as %s under %s, offering only %s", async (_branch, code, title, button, afterSend, patch) => {
		const app = await openBridge(memoryStore(), patch)
		await submit(app)
		await expectStop(code, title, button)
		expect(shown().queryByText(AFTER_SEND) !== null).toBe(afterSend)
	})

	test("a bridge whose wait for Aztec failed after its send opens again from Balances, reads again and reaches its claim with nothing resent", async () => {
		let waits = 0
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				waitClaimable: (record, signal) =>
					waits++ === 0 ? Promise.reject(new Error("node down")) : session.waitClaimable(record, signal),
			})),
		)
		await submit(app)
		await expectStop("CLAIMABLE_UNREAD", "Your bridge was sent", "Check again")
		const sent = app.control.state().sent
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await app.user.click(within(await screen.findByTestId("bridge-record")).getByRole("button", { name: "Open" }))
		await landed()
		act(() => app.control.advance(6))
		await screen.findByRole("button", { name: "Claim on Aztec" })
		expect(screen.queryByTestId("bridge-failure")).toBeNull()
		expect(app.control.state().sent).toEqual(sent)
	})

	// Fails if a wait for Aztec that fails on a bridge already mined offers a send of the note that bridged (Prove
	// again), or no way on: its one step is Check again, which reads and waits again, and then Claim.
	test.each([
		["fails without a code", "CLAIMABLE_UNREAD", () => new Error("node down")],
		["fails with a node down", "CLAIMABLE_UNREAD", () => new BridgeFailure("RPC_FAILED")],
	] as const)("a wait for Aztec that %s stops as %s with Check again, which waits again", async (_branch, code, err) => {
		let fails = true
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				waitClaimable: (record, signal) => (fails ? Promise.reject(err()) : session.waitClaimable(record, signal)),
			})),
		)
		await submit(app)
		await expectStop(code, "Your bridge was sent", "Check again")
		fails = false
		await app.user.click(shown().getByRole("button", { name: "Check again" }))
		act(() => app.control.advance(6))
		await screen.findByRole("button", { name: "Claim on Aztec" })
	})

	// Fails if Check again on a bridge already sent, whose read fails, reads as a stop before the send ("The bridge
	// stopped", "this step sent nothing"): a failed read is the wait's own stop, and any other cause keeps its sentence
	// beside the after-send line. Each starts from another stop, so the one asserted is Check again's.
	test.each([
		[
			"fails",
			() => new BridgeFailure("DEPLOYMENT_MISMATCH"),
			"DEPLOYMENT_MISMATCH",
			() => new BridgeFailure("RPC_FAILED"),
			"CLAIMABLE_UNREAD",
			false,
		],
		[
			"is refused by the deployment check",
			() => new Error("node down"),
			"CLAIMABLE_UNREAD",
			() => new BridgeFailure("DEPLOYMENT_MISMATCH"),
			"DEPLOYMENT_MISMATCH",
			true,
		],
	] as const)(
		"Check again on a sent bridge whose read %s keeps it sent, offering only Check again",
		async (_branch, waitErr, first, readErr, code, line) => {
			let down = false
			const app = await openBridge(
				memoryStore(),
				sessionWith((session) => ({
					waitClaimable: () => Promise.reject(waitErr()),
					records: () => (down ? Promise.reject(readErr()) : session.records()),
				})),
			)
			await submit(app)
			await expectStop(first, "Your bridge was sent", "Check again")
			down = true
			await app.user.click(shown().getByRole("button", { name: "Check again" }))
			await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe(code))
			await expectStop(code, "Your bridge was sent", "Check again")
			expect(shown().queryByText(AFTER_SEND) !== null).toBe(line)
		},
	)

	// Fails if Check again on a verified bridge's stop, its note on screen, takes the journal's earlier revert of that
	// note for the bridge's fate and offers Prove again of the note that bridged; it waits on the bridge again instead.
	test("a wait for Aztec that fails, then a journal showing only an earlier revert, still waits again on Check again", async () => {
		let fails = true
		let earlier = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				waitClaimable: (record, signal) =>
					fails ? Promise.reject(new BridgeFailure("RPC_FAILED")) : session.waitClaimable(record, signal),
				records: async () => {
					const all = await session.records()
					if (!earlier) return all
					const step = { error: "REVERTED" }
					const hash = `0x${"e0".repeat(32)}` as const
					return [{ id: "earlier", nullifier: nullifierOf(NOTE), recipient: ACCOUNTS.aztec, amount: 70n, l1TxHash: hash, step }]
				},
			})),
		)
		await submit(app)
		await expectStop("CLAIMABLE_UNREAD", "Your bridge was sent", "Check again")
		earlier = true
		fails = false
		await app.user.click(shown().getByRole("button", { name: "Check again" }))
		act(() => app.control.advance(6))
		await screen.findByRole("button", { name: "Claim on Aztec" })
		expect(screen.queryByRole("button", { name: "Prove again" })).toBeNull()
	})

	// Fails if Check again on a verified bridge's stop, with its journal record gone and recover behind (as after a claim
	// elsewhere, which drops both), waits on the bridge again: its inclusion alone would offer Claim of a message perhaps
	// consumed. It keeps a read-only stop until the reads show the bridge unclaimed.
	test("a wait for Aztec that fails, then a cleared journal and recover behind, keeps a read-only stop until recover lists it", async () => {
		let fails = true
		let behind = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				waitClaimable: (record, signal) =>
					fails ? Promise.reject(new BridgeFailure("RPC_FAILED")) : session.waitClaimable(record, signal),
				records: async () => (behind ? [] : session.records()),
				recover: async (to) => (behind ? [] : session.recover(to)),
			})),
		)
		await submit(app)
		await expectStop("CLAIMABLE_UNREAD", "Your bridge was sent", "Check again")
		behind = true
		fails = false
		await app.user.click(shown().getByRole("button", { name: "Check again" }))
		await expectStop("NOT_CLAIMABLE", "Your bridge was sent", "Check again")
		shown().getByText(AFTER_SEND)
		behind = false
		await app.user.click(shown().getByRole("button", { name: "Check again" }))
		act(() => app.control.advance(6))
		await screen.findByRole("button", { name: "Claim on Aztec" })
	})

	// Fails if Balances' Check again, on a note the pool reads unconfirmed while the bridge screen holds its verified
	// bridge, starts from an unconfirmed stop offering Send again, or the note row offers Send again: the note bridged.
	test("Balances' Check again on a note read unconfirmed while its bridge is verified on screen never offers Send again", async () => {
		let fails = true
		let lagging = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				waitClaimable: (record, signal) =>
					fails ? Promise.reject(new BridgeFailure("RPC_FAILED")) : session.waitClaimable(record, signal),
				records: async () => {
					const all = await session.records()
					if (!lagging) return all
					return all.map((r) => ({
						id: r.id,
						nullifier: r.nullifier,
						recipient: r.recipient,
						amount: r.amount,
						step: "submitted" as const,
					}))
				},
				recover: async (to) => (lagging ? [] : session.recover(to)),
				notes: async () =>
					(await session.notes()).map((n) => (lagging && n.commitment === NOTE ? { ...n, status: "approved" as const } : n)),
			})),
		)
		await submit(app)
		await expectStop("CLAIMABLE_UNREAD", "Your bridge was sent", "Check again")
		lagging = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText("We can't see your transaction yet"))
		expect(noteRow(NOTE).queryByRole("button", { name: "Send again" })).toBeNull()
		await app.user.click(noteRow(NOTE).getByRole("button", { name: "Check again" }))
		await expectStop("NOT_CLAIMABLE", "Your bridge was sent", "Check again")
		shown().getByText(AFTER_SEND)
		lagging = false
		fails = false
		await app.user.click(shown().getByRole("button", { name: "Check again" }))
		act(() => app.control.advance(6))
		await screen.findByRole("button", { name: "Claim on Aztec" })
	})

	// Fails if Balances' Check again, on a note the pool reads unconfirmed while the bridge screen holds its bridge with a
	// claim out, replaces that screen: it offers Claim while it reads, and its reading drops the claim's pending state.
	test("Balances' Check again on a note read unconfirmed while its claim is out on screen keeps the claim pending", async () => {
		let lagging = false
		let held: Promise<void> | null = null
		let release = () => {}
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => {
					if (held) await held
					const all = await session.records()
					if (!lagging) return all
					return all.map((r) => ({
						id: r.id,
						nullifier: r.nullifier,
						recipient: r.recipient,
						amount: r.amount,
						step: "submitted" as const,
					}))
				},
				recover: async (to) => (lagging ? [] : session.recover(to)),
				notes: async () =>
					(await session.notes()).map((n) => (lagging && n.commitment === NOTE ? { ...n, status: "approved" as const } : n)),
			})),
		)
		await submit(app)
		await landed()
		act(() => app.control.advance(6))
		await screen.findByText("Next, you")
		app.control.failNext("claim", "DROPPED")
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("Aztec has not included the claim yet")
		lagging = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText("We can't see your transaction yet"))
		held = new Promise<void>((r) => (release = r))
		await app.user.click(noteRow(NOTE).getByRole("button", { name: "Check again" }))
		await screen.findByText("Aztec has not included the claim yet")
		expect(screen.queryByRole("button", { name: "Claim on Aztec" })).toBeNull()
		release()
		held = null
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0))
		})
		screen.getByText("Aztec has not included the claim yet")
		expect(screen.queryByRole("button", { name: "Claim on Aztec" })).toBeNull()
	})

	// Fails if the note row, or the main Bridge to Aztec that could pick the note, starts a new bridge (replacing the
	// bridge screen) while that screen holds the note's bridge verified and the pool, behind, reads the note unspent
	// with no record.
	test("a note whose bridge the screen holds verified offers no new bridge while the pool reads it unspent", async () => {
		let behind = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => (behind ? [] : session.records()),
				recover: async (to) => (behind ? [] : session.recover(to)),
				notes: async () =>
					(await session.notes()).map((n) => (behind && n.commitment === NOTE ? { ...n, status: "approved" as const } : n)),
			})),
		)
		await submit(app)
		await landed()
		act(() => app.control.advance(6))
		await screen.findByRole("button", { name: "Claim on Aztec" })
		behind = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText("Bridge in progress"))
		expect(noteRow(NOTE).queryByRole("button", { name: "Bridge to Aztec" })).toBeNull()
		await waitFor(() => expect([disabled(mainBridge()), reasonOf(mainBridge())]).toEqual([true, HELD_NOTE]))
		await app.user.click(noteRow(NOTE).getByRole("button", { name: "Open" }))
		await screen.findByRole("button", { name: "Claim on Aztec" })
	})

	// Fails if the main button's held reason hides the screen's own block: while a claim is out with the wallet, that block
	// comes first, the note the screen holds listed behind or not.
	test("the main bridge names a claim out on screen before a held note the pool lists behind", async () => {
		let behind = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				records: async () => (behind ? [] : session.records()),
				recover: async (to) => (behind ? [] : session.recover(to)),
				notes: async () =>
					(await session.notes()).map((n) => (behind && n.commitment === NOTE ? { ...n, status: "approved" as const } : n)),
			})),
		)
		await submit(app)
		await landed()
		act(() => app.control.advance(6))
		app.control.hangNext("claim")
		await app.user.click(await screen.findByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("Approve the claim in your Aztec wallet")
		behind = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText("Bridge in progress"))
		await waitFor(() =>
			expect([disabled(mainBridge()), reasonOf(mainBridge())]).toEqual([true, "Finish the bridge in progress first."]),
		)
	})

	// Fails if a bridge opened from its record with no note on screen leaves its note free once the pool, behind, lists
	// it unspent with no record: the screen finds the note by its nullifier, not by a note on screen. The main button's
	// figure fails to read meanwhile; the held note is the reason that outlasts that read.
	test("a bridge opened with no note on screen holds its note's row and the main bridge once the pool lists the note behind", async () => {
		const store = memoryStore()
		const first = await openBridge(store)
		await submit(first)
		await landed()
		first.unmount()
		let behind = false
		const app = await reload(
			store,
			sessionWith((session) => {
				const batch = session.batch
				return {
					notes: async () =>
						(await session.notes()).flatMap((n) =>
							n.commitment !== NOTE ? [n] : behind ? [{ ...n, status: "approved" as const }] : [],
						),
					records: async () => (behind ? [] : session.records()),
					recover: async (to) => (behind ? [] : session.recover(to)),
					...(batch && {
						batch: {
							...batch,
							limits: async () => {
								if (behind) throw new BridgeFailure("RPC_FAILED")
								return batch.limits()
							},
						},
					}),
				}
			}),
		)
		await app.user.click(within(await screen.findByTestId("bridge-record")).getByRole("button", { name: "Open" }))
		act(() => app.control.advance(6))
		await screen.findByRole("button", { name: "Claim on Aztec" })
		behind = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText("Bridge in progress"))
		expect(noteRow(NOTE).queryByRole("button", { name: "Bridge to Aztec" })).toBeNull()
		await waitFor(() => expect([disabled(mainBridge()), reasonOf(mainBridge())]).toEqual([true, HELD_NOTE]))
	})

	// Fails if Check again on a bridge reopened with no note on screen (its note no longer listed) does nothing, or if
	// Open on a stopped wait shows the dead stop again instead of following the record anew.
	test.each(["Check again", "Open"] as const)(
		"a reopened bridge whose wait for Aztec failed, with no note on screen, waits again on %s",
		async (way) => {
			const store = memoryStore()
			const first = await openBridge(store)
			await submit(first)
			await landed()
			first.unmount()
			let fails = true
			const app = await reload(
				store,
				sessionWith((session) => ({
					notes: async () => (await session.notes()).filter((n) => n.commitment !== NOTE),
					waitClaimable: (record, signal) =>
						fails ? Promise.reject(new BridgeFailure("RPC_FAILED")) : session.waitClaimable(record, signal),
				})),
			)
			const open = async () =>
				app.user.click(within(await screen.findByTestId("bridge-record")).getByRole("button", { name: "Open" }))
			await open()
			await expectStop("CLAIMABLE_UNREAD", "Your bridge was sent", "Check again")
			fails = false
			if (way === "Check again") await app.user.click(shown().getByRole("button", { name: "Check again" }))
			else {
				await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
				await open()
			}
			act(() => app.control.advance(6))
			await screen.findByRole("button", { name: "Claim on Aztec" })
		},
	)

	test("a claim reverted for a listed reason shows that reason's sentence", async () => {
		const app = await claimable(
			sessionWith(() => ({
				claim: async (_id, on) => {
					on.handoff()
					return { txHash: `0x${"ab".repeat(32)}`, status: "reverted", block: 1, reason: "Assertion failed: root retired" }
				},
			})),
		)
		await app.user.click(screen.getByRole("button", { name: "Claim on Aztec" }))
		await expectStop("CLAIM_REVERTED", "The claim reverted", "Claim again")
		shown().getByText(revertCopy("root retired") as string)
	})

	test("an unconfirmed bridge whose note reads spent at the next refresh says it did not land", async () => {
		let spent = false
		const app = await openBridge(
			memoryStore(),
			sessionWith((session) => ({
				notes: async () =>
					(await session.notes()).map((n) => (spent && n.commitment === NOTE ? { ...n, status: "spent" as const } : n)),
			})),
		)
		app.control.failNext("submit", "UNCERTAIN")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText(UNCERTAIN_WORST_CASE))
		spent = true
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await screen.findByText("A bridge did not land")
		screen.getByText(messageOf("CONSUMED_ELSEWHERE"))
		expect(screen.queryAllByTestId("note-row").map((r) => r.dataset.commitment)).not.toContain(NOTE.toString())
	})

	// Fails if an unconfirmed bridge whose note the pool shows neither unspent nor spent is listed as not landed: its note
	// may be leaving by another exit, or the reading missed it, and Check again reads the pool again.
	test.each(["exiting", "missing", "missing, the last note"] as const)(
		"an unconfirmed bridge whose note reads %s at the next refresh says its note is not known yet, with Check again",
		async (status) => {
			let neither = false
			const app = await openBridge(
				memoryStore(),
				sessionWith((session) => ({
					notes: async () => {
						const notes = await session.notes()
						if (!neither) return notes
						if (status === "exiting") return notes.map((n) => (n.commitment === NOTE ? { ...n, status } : n))
						return status === "missing" ? notes.filter((n) => n.commitment !== NOTE) : []
					},
				})),
			)
			app.control.failNext("submit", "UNCERTAIN")
			await submit(app)
			await screen.findByText("We can't see your transaction yet")
			await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
			await waitFor(() => noteRow(NOTE).getByText(UNCERTAIN_WORST_CASE))
			neither = true
			await app.user.click(screen.getByRole("button", { name: "Refresh" }))
			const callout = (await screen.findByText("A bridge's note is not known yet")).closest("[role]") as HTMLElement
			within(callout).getByText(messageOf("NOTE_UNREAD"))
			expect(screen.queryByText("A bridge did not land")).toBeNull()
			neither = false
			await app.user.click(within(callout).getByRole("button", { name: "Check again" }))
			await waitFor(() => expect(screen.queryByText("A bridge's note is not known yet")).toBeNull())
		},
	)

	// Fails if a bridge whose own transaction is out shows nowhere because its note has no row: spent, exited or missing
	// from the reading, it is listed under the bridges in progress, in flight, with its hash.
	test.each([
		["pending, its note spent", "pending", "spent"],
		["pending, its note missing from the reading", "pending", "missing"],
		["mined, its event unread, its note missing from the reading", "mined", "missing"],
		["pending, the reading showing no note at all", "pending", "none"],
	] as const)("a bridge %s is listed in flight with its hash", async (_name, tx, note) => {
		const H = `0x${"ab".repeat(32)}` as const
		const out = {
			id: "out",
			nullifier: nullifierOf(NOTE),
			recipient: ACCOUNTS.aztec,
			amount: 70_000_000n,
			step: "submitted",
			l1TxHash: H,
		} as const
		const app = renderApp({
			store: memoryStore(),
			patch: sessionWith((session) => ({
				records: async () => [...(await session.records()), out],
				notes: async () =>
					(await session.notes()).flatMap((n) => {
						if (note === "none") return []
						if (n.commitment !== NOTE) return [n]
						return note === "missing" ? [] : [{ ...n, status: "spent" as const }]
					}),
				l1TxState: async (h) => (h === H ? tx : session.l1TxState(h)),
			})),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		const hash = await screen.findByText(H)
		within(hash.closest("[role]") as HTMLElement).getByText(messageOf("IN_FLIGHT"))
	})

	// Fails if one transaction's records whose notes have no row leave its group, or read as waiting once it went through:
	// they show as one group, each with that hash and the words of its own state.
	test.each([
		["pending at the RPC", 3, "submitted", "pending"],
		["gone through, their results unread", 2, { error: "MINED_UNREAD" }, "unknown"],
	] as const)(
		"one transaction's records %s, whose notes the reading misses, show as one group, each with its state and hash",
		async (_name, n, step, tx) => {
			const H = `0x${"ac".repeat(32)}` as const
			const out = [0xa1n, 0xa2n, 0xa3n]
				.slice(0, n)
				.map(
					(nullifier) =>
						({ id: `out-${nullifier}`, nullifier, recipient: ACCOUNTS.aztec, amount: 10_000_000n, step, l1TxHash: H }) as const,
				)
			const app = renderApp({
				store: memoryStore(),
				patch: sessionWith((session) => ({
					records: async () => [...(await session.records()), ...out],
					l1TxState: async (h) => (h === H ? tx : session.l1TxState(h)),
				})),
			})
			await signIn(app.user)
			await connectAztec(app.user)
			const group = within(await screen.findByTestId("bridge-group"))
			group.getByText(`One Ethereum transaction · ${n} notes`)
			const words = tx === "pending" ? IN_FLIGHT_STATE : WENT_THROUGH_STATE
			expect([group.getAllByText(words).length, group.getAllByText(H).length]).toEqual([n, n])
		},
	)

	test("an unconfirmed send's Check again and Send again close while no Aztec wallet is connected", async () => {
		const app = await openBridge()
		app.control.failNext("submit", "UNCERTAIN")
		await submit(app)
		await screen.findByText("We can't see your transaction yet")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText(UNCERTAIN_WORST_CASE))
		act(() => app.control.disconnectAztec())
		for (const name of ["Check again", "Send again"])
			await waitFor(() => expect(noteRow(NOTE).getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(true))
		expect(noteRow(NOTE).getAllByText(messageOf("AZTEC_NOT_CONNECTED"))).toHaveLength(2)
	})
})

describe("a Send again that stops before the wallet is asked, after an uncertain send", () => {
	const UNSEEN = "We can't see your transaction yet"
	const alertButtons = () =>
		within(screen.getByRole("alert"))
			.queryAllByRole("button")
			.map((b) => b.textContent)

	test.each([
		["preflight", "SPONSOR_SHORT"],
		["preflight", "CHAIN_MISMATCH"],
		["prove", "PROVE_FAILED"],
		["submit", "PREFLIGHT_REQUIRED"],
		["submit", "SPONSOR_SHORT"],
		["submit", "CHAIN_MISMATCH"],
	] as const)("stopped at %s with %s: the uncertain stop comes back whole, with the failure's sentence below it", async (op, code) => {
		const store = memoryStore()
		const app = await openBridge(store)
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText(UNSEEN)
		app.control.failNext(op, code)
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		const line = await screen.findByText(messageOf(code))
		expect(screen.getByTestId("bridge-failure").dataset.code).toBe("UNCERTAIN")
		screen.getByText(UNSEEN)
		screen.getByText(UNCERTAIN_WORST_CASE)
		// The failure's own button is not offered; its sentence is the latest line, below the stop.
		expect(alertButtons()).toEqual(["Check again", "Send again"])
		expect(screen.getByRole("alert").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect(app.control.state().sent.l1).toBe(0)
		// The note row and a reload show the same open send.
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText(UNSEEN))
		expect(
			noteRow(NOTE)
				.queryAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Check again", "Send again"])
		app.unmount()
		await reload(store)
		await waitFor(() => noteRow(NOTE).getByText(UNSEEN))
	})

	// Fails if a Send again the signer did not answer loses the uncertain stop it was pressed from, offers its Send again
	// while the verdict stands, here or on the note's row, closes the row's Check again, which only reads, or if the
	// page's own re-check does not give Send again back once the signer answers.
	test("a Send again the signer did not answer puts the uncertain stop back with Check again alone, until the page's re-check passes", async () => {
		const app = await openBridge(memoryStore(), undefined, undefined, { signer: true })
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText(UNSEEN)
		app.control.failSigner("SIGNER_UNREACHABLE")
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await screen.findByText(messageOf("SIGNER_UNREACHABLE"))
		expect(screen.getByTestId("bridge-failure").dataset.code).toBe("UNCERTAIN")
		expect(alertButtons()).toEqual(["Check again"])
		expect(screen.queryByText(UNCERTAIN_WORST_CASE)).toBeNull()
		within(screen.getByTestId("signer-stop")).getByText(
			/Your notes stay where they are; a transaction already sent may still land\. The page checks again by itself\.$/,
		)
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const row = () => noteRow(NOTE)
		await waitFor(() => row().getByText(UNSEEN))
		const button = (name: string) => row().getByRole<HTMLButtonElement>("button", { name })
		expect([button("Check again").disabled, button("Send again").disabled]).toEqual([false, true])
		expect(row().getByText("This page could not reach the bridge's enclave signer, or finish checking it in time.")).toBeDefined()
		// The page checks again 30 s later, by the chain's clock here.
		app.control.failSigner(null)
		act(() => app.control.advance(2))
		await act(() => new Promise((r) => setTimeout(r, 20)))
		screen.getByTestId("signer-stop")
		act(() => app.control.advance(1))
		await waitFor(() => expect(screen.queryByTestId("signer-stop")).toBeNull())
		await waitFor(() => expect(button("Send again").disabled).toBe(false))
		expect(app.control.state().sent.l1).toBe(0)
	})

	test("a Send again from the balances page refused before it starts opens the uncertain stop with the refusal below, not a live form", async () => {
		const app = await openBridge()
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText(UNSEEN)
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(NOTE).getByText(UNSEEN))
		act(() => app.control.setL1Chain(1))
		await app.user.click(noteRow(NOTE).getByRole("button", { name: "Send again" }))
		const line = await screen.findByText(messageOf("CHAIN_MISMATCH"))
		expect(screen.getByTestId("bridge-failure").dataset.code).toBe("UNCERTAIN")
		expect(alertButtons()).toEqual(["Check again", "Send again"])
		expect(screen.getByRole("alert").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect(app.control.state().sent.l1).toBe(0)
	})

	test.each([
		[
			"the wrong network",
			"CHAIN_MISMATCH",
			(c: FixtureControl) => c.setL1Chain(1),
			(c: FixtureControl) => c.setL1Chain(31337),
			ACCOUNTS.sender,
		],
		[
			"the owner's account",
			"SENDER_IS_OWNER",
			(c: FixtureControl) => c.selectL1Account("owner"),
			(c: FixtureControl) => c.selectL1Account("sender"),
			ACCOUNTS.owner,
		],
	] as const)(
		"a balances-page Send again refused for %s goes on from the stop once the wallet is fixed, and the stop then binds the fixed wallet",
		async (_name, code, wrong, fixed, refusedFrom) => {
			const app = await openBridge()
			app.control.failNext("send", "LOST")
			await submit(app)
			await screen.findByText(UNSEEN)
			await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
			await waitFor(() => noteRow(NOTE).getByText(UNSEEN))
			act(() => wrong(app.control))
			await app.user.click(noteRow(NOTE).getByRole("button", { name: "Send again" }))
			await screen.findByText(messageOf(code))
			const sendAgain = () => app.user.click(within(screen.getByRole("alert")).getByRole("button", { name: "Send again" }))
			const from = () => within(screen.getByTestId("bridge-form")).getByText("Sent from (Ethereum)").nextElementSibling?.textContent
			expect(from()).toBe(shortHex(refusedFrom))
			act(() => fixed(app.control))
			// The stop binds nothing yet, so it shows the wallet its press sends from.
			await waitFor(() => expect(from()).toBe(shortHex(ACCOUNTS.sender)))
			app.control.failNext("prove", "PROVE_FAILED")
			await sendAgain()
			await screen.findByText(messageOf("PROVE_FAILED"))
			expect(screen.queryByText(messageOf("CONTEXT_CHANGED"), { exact: false })).toBeNull()
			act(() => app.control.setL1Chain(1))
			await sendAgain()
			await screen.findByText(messageOf("CONTEXT_CHANGED"), { exact: false })
			act(() => app.control.setL1Chain(31337))
			await sendAgain()
			await waitFor(() => expect(app.control.state().sent.l1).toBe(1))
		},
	)

	test("a context change caught before the attempt starts is a notice: the uncertain stop stays whole", async () => {
		const app = await openBridge()
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByText(UNSEEN)
		act(() => app.control.setL1Chain(1))
		await app.user.click(screen.getByRole("button", { name: "Send again" }))
		await act(() => new Promise((r) => setTimeout(r, 50)))
		expect(screen.getByTestId("bridge-failure").dataset.code).toBe("UNCERTAIN")
		screen.getByText(UNCERTAIN_WORST_CASE)
		expect(alertButtons()).toEqual(["Check again", "Send again"])
	})
})
