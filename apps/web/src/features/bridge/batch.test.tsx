// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { chainName } from "../../data/chain"
import { BridgeFailure, messageOf, REVERTED_READ_SINCE, UNCERTAIN_WORST_CASE } from "../../data/errors"
import { IN_FLIGHT_STATE } from "../../data/model"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { nullifierOf } from "../../data/fixtures/session"
import { createWorld } from "../../data/fixtures/world"
import type { Session } from "../../data/ports"
import type { DataSource } from "../../data/source"
import type { BridgeRecordView, PoolNoteView } from "../../data/stack-types"
import { target } from "../../target"
import { connectAztec, memoryStore, noteRow, renderApp, sections, signIn } from "../../test-utils/app"
import { labelHex, shortHex } from "../../ui"
import { RESENDS_EARLIER } from "./Failure"
import { signerReason } from "./SignerStop"

afterEach(cleanup)

const USDC = 1_000_000n
/** The seeded approved note (100 under `LABELS.bridgeable`), and the ones a test adds beside it. */
const [A, B, C, D, E] = [0x1001n, 0x2001n, 0x2002n, 0x2003n, 0x2004n]
const B60 = { commitment: B, label: LABELS.active, value: 60n * USDC }
const C40 = { commitment: C, label: LABELS.shielded, value: 40n * USDC }

/** A page store whose world also holds `extra`, every one approved. */
function storeWith(...extra: { commitment: bigint; label: bigint; value: bigint }[]) {
	const store = memoryStore()
	const world = createWorld({ chainId: target.l1ChainId, storage: store })
	world.update((s) => void s.notes.push(...extra.map((n) => ({ ...n, status: "approved" as const }))))
	return store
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

/** Every proof the session is asked for, by note, and the options of every single submit. */
function counting() {
	const seen = { proved: [] as bigint[], options: [] as unknown[] }
	const patch = sessionWith((session) => ({
		prove: (a) => {
			seen.proved.push(a.note)
			return session.prove(a)
		},
		submit: (p, a, on, o) => {
			seen.options.push(o)
			return session.submit(p, a, on, o)
		},
	}))
	return { seen, patch }
}

/**
 * Signed in as the owner, Aztec connected and the separate sender selected, on Balances; also a reload over `store`.
 * `build` as `renderApp`'s.
 */
async function home(store: ReturnType<typeof memoryStore>, patch?: (s: DataSource) => DataSource, build?: { signer: true }) {
	const app = renderApp({ store, ...(patch ? { patch } : {}), ...(build ? { build } : {}) })
	act(() => app.control.selectL1Account("owner"))
	await signIn(app.user)
	await connectAztec(app.user)
	act(() => app.control.selectL1Account("sender"))
	return app
}

type App = Awaited<ReturnType<typeof home>>

/** As `home`, with the Aztec wallet sharing its second account too; a bridge goes into the first. */
async function homeSharing(store: ReturnType<typeof memoryStore>, patch: (s: DataSource) => DataSource): Promise<App> {
	const app = renderApp({ store, patch })
	act(() => app.control.selectL1Account("owner"))
	await signIn(app.user)
	act(() => app.control.shareSecondAccount())
	await app.user.click(screen.getByTestId("connect-button"))
	await app.user.click(await screen.findByTestId("wallet-option"))
	await app.user.click(await screen.findByTestId("emoji-confirm"))
	await waitFor(() => expect(screen.getAllByTestId("aztec-account")).toHaveLength(2))
	act(() => app.control.selectL1Account("sender"))
	return app
}

const mainEntry = () => within(screen.getByTestId("bridge-main"))
const formButton = () => within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
const stage = () => screen.getByTestId("bridge-screen").dataset.batch

/** The main form, opened once the figure has read, with `amount` typed. */
async function openMain(app: App, amount: string) {
	const button = () => mainEntry().getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
	await waitFor(() => expect(button().disabled).toBe(false))
	await app.user.click(button())
	await app.user.type(screen.getByLabelText(/Amount to bridge/), amount)
}

async function submit(app: App) {
	await waitFor(() => expect(formButton().disabled).toBe(false))
	await app.user.click(formButton())
}

const pickRow = (note: bigint) => {
	const row = screen.getAllByTestId("pick-row").find((r) => r.dataset.note === note.toString())
	if (!row) throw new Error(`no pick row for ${note}`)
	return within(row)
}
const buttonsOf = (scope: HTMLElement) =>
	within(scope)
		.queryAllByRole("button")
		.map((b) => b.textContent)

/** 100, 60, 40, 30 and 20: one more note than one bridge carries. */
const FIVE = [B60, C40, { commitment: D, label: LABELS.revoked, value: 30n * USDC }, { ...B60, commitment: E, value: 20n * USDC }]

/** Each note the form says the bridge spends: its commitment, its label, what it takes and what stays. */
const spends = () =>
	screen
		.getAllByTestId("spend")
		.map((r) => [
			r.dataset.note,
			within(r).getByTitle(/^0x/).title,
			within(r).getByTestId("spend-amount").textContent,
			within(r).getByTestId("spend-change").textContent,
		])

describe("the main entry", () => {
	test("with every note awaiting approval, says so in place of a zero, and under the button only while nothing else blocks it", async () => {
		const store = memoryStore()
		createWorld({ chainId: target.l1ChainId, storage: store }).update((s) => {
			for (const n of s.notes) n.status = "pending"
		})
		const app = renderApp({ store })
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		const why = "Nothing to bridge yet: a note can be bridged once the pool approves it."
		await mainEntry().findByText(why)
		mainEntry().getByText(messageOf("AZTEC_NOT_CONNECTED"))
		expect(mainEntry().queryByTestId("bridgeable")).toBeNull()
		await connectAztec(app.user)
		await waitFor(() => expect(mainEntry().queryByText(messageOf("AZTEC_NOT_CONNECTED"))).toBeNull())
		const button = mainEntry().getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
		expect(button.disabled).toBe(true)
		expect(mainEntry().getAllByText(why)).toHaveLength(1)
		expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe(why)
	})

	test("shows the most one bridge carries, and no row calls a usable note out of it, since an amount can pick any", async () => {
		await home(storeWith(...FIVE))
		await waitFor(() => expect(mainEntry().getByTestId("bridgeable").textContent).toBe("Bridge at most 230 USDC (up to 4 notes)"))
		expect(screen.queryByText(/Not in the main bridge/)).toBeNull()
		for (const n of [A, B, C, D, E]) noteRow(n).getByRole("button", { name: "Bridge to Aztec" })
		// A note the pool has not approved keeps its own reason.
		noteRow(0x1002n).getByText("The pool has not approved this note")
	})

	test("names each note the amount spends, with its label, what it takes and what stays, and the bridge spends exactly those", async () => {
		const app = await home(storeWith(...FIVE))
		await openMain(app, "205")
		await waitFor(() =>
			expect(spends()).toEqual([
				[A.toString(), labelHex(LABELS.bridgeable), "100 USDC", "The whole note"],
				[B.toString(), labelHex(LABELS.active), "60 USDC", "The whole note"],
				[C.toString(), labelHex(LABELS.shielded), "40 USDC", "The whole note"],
				[E.toString(), labelHex(LABELS.active), "5 USDC", "15 USDC stays in the pool under this label"],
			]),
		)
		await submit(app)
		await waitFor(() => expect(stage()).toBe("waiting"))
		const { notes, bridges } = app.control.state()
		const spent = notes.filter((n) => n.status === "spent").map((n) => n.commitment)
		expect(spent.sort()).toEqual([A, B, C, E].map(String).sort())
		expect(bridges.map((b) => b.amount).sort()).toEqual([100n, 60n, 40n, 5n].map((v) => (v * USDC).toString()).sort())
	})

	test("with batches off, the form names the one note the amount picks, past the largest, and the bridge spends it", async () => {
		const app = await home(
			storeWith(B60),
			sessionWith((session) => {
				const port = session.batch as NonNullable<Session["batch"]>
				return { batch: { ...port, limits: async () => ({ ...(await port.limits()), maxBatch: 1 }) } }
			}),
		)
		await waitFor(() => expect(mainEntry().getByTestId("bridgeable").textContent).toBe("Bridge at most 100 USDC (one note at a time)"))
		expect(screen.queryByText(/Not in the main bridge|only the largest/)).toBeNull()
		await openMain(app, "50")
		await waitFor(() =>
			expect(spends()).toEqual([[B.toString(), labelHex(LABELS.active), "50 USDC", "10 USDC stays in the pool under this label"]]),
		)
		await submit(app)
		await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
		screen.getByText("From the 60 USDC note. 10 stays in the pool under the same label.")
		expect(app.control.state().notes.find((n) => n.commitment === B.toString())?.status).toBe("spent")
		expect(app.control.state().bridges.map((b) => b.amount)).toEqual([(50n * USDC).toString()])
	})

	test("a refused Submit of one note leaves no note in the header, which follows the form's picks for the next amount", async () => {
		let grown = false
		const extra = (n: PoolNoteView): PoolNoteView => ({ ...n, commitment: D, value: 55n * USDC })
		const app = await home(
			storeWith(B60),
			sessionWith((session) => ({
				notes: async () => {
					const notes = await session.notes()
					return grown && notes[0] ? [...notes, extra(notes[0])] : notes
				},
			})),
		)
		await openMain(app, "50")
		await waitFor(() => expect(spends().map(([note]) => note)).toEqual([B.toString()]))
		grown = true
		await submit(app)
		await screen.findByText(messageOf("SELECTION_CHANGED"))
		expect(screen.queryByText(/^From the /)).toBeNull()

		const field = screen.getByLabelText(/Amount to bridge/)
		await app.user.clear(field)
		await app.user.type(field, "150")
		await waitFor(() => expect(spends().map(([note]) => note)).toEqual([A.toString(), D.toString()]))
		expect(screen.queryByText(/^From the /)).toBeNull()
		expect(app.control.state().sent.l1).toBe(0)
	})

	test("says before the send that one transaction links several notes and names the change; one note bridges as today", async () => {
		const app = await home(storeWith(B60, C40))
		const field = () => screen.getByLabelText(/Amount to bridge/)
		await openMain(app, "150")
		const line = await screen.findByTestId("linkage")
		expect(line.textContent).toContain("These 2 notes go in one Ethereum transaction, which shows publicly that they belong together.")
		expect(line.textContent).toContain("10 USDC stays in the pool under")
		within(line).getByTitle(labelHex(LABELS.active))

		await app.user.clear(field())
		await app.user.type(field(), "201")
		await screen.findByText(messageOf("OVER_BRIDGEABLE"))
		const form = within(screen.getByTestId("bridge-form"))
		expect(form.getByRole<HTMLButtonElement>("button", { name: "Enter a valid amount" }).disabled).toBe(true)

		await app.user.clear(field())
		await app.user.type(field(), "90")
		await waitFor(() => expect(screen.queryByTestId("linkage")).toBeNull())
		await submit(app)
		await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
		expect(stage()).toBeUndefined()
		expect(app.control.state().bridges.map((b) => b.amount)).toEqual([(90n * USDC).toString()])
	})

	test("refuses a selection that changed after the form showed it, before any proof, and shows the new one", async () => {
		let grown = false
		const extra = (n: PoolNoteView): PoolNoteView => ({ ...n, commitment: D, value: 200n * USDC })
		const { seen, patch: count } = counting()
		const app = await home(storeWith(B60), (s) =>
			sessionWith((session) => ({
				notes: async () => {
					const notes = await session.notes()
					return grown && notes[0] ? [...notes, extra(notes[0])] : notes
				},
			}))(count(s)),
		)
		await openMain(app, "130")
		await screen.findByTestId("linkage")
		grown = true
		await submit(app)
		await screen.findByText(messageOf("SELECTION_CHANGED"))
		expect(seen.proved).toEqual([])
		expect(app.control.state().sent.l1).toBe(0)
		await waitFor(() => expect(screen.queryByTestId("linkage")).toBeNull())
	})

	test("Submit closes while it picks the notes, so a second click cannot pick others, and one wallet request goes out", async () => {
		const held: { gate: Promise<void> | null; open(): void } = { gate: null, open: () => {} }
		const app = await home(
			storeWith(B60),
			sessionWith((session) => ({
				notes: async () => {
					await held.gate
					return session.notes()
				},
			})),
		)
		await openMain(app, "160")
		await waitFor(() => expect(formButton().disabled).toBe(false))
		held.gate = new Promise((r) => {
			held.open = r
		})
		await app.user.click(formButton())
		await waitFor(() => expect(formButton().disabled).toBe(true))
		screen.getByText("Picking the notes…")
		held.gate = null
		held.open()
		await waitFor(() => expect(stage()).toBe("waiting"))
		expect(app.control.state().sent.l1).toBe(1)
	})

	test("from Submit until its notes are picked, the amount and its list stay as submitted, the linkage line included", async () => {
		const held: { gate: Promise<void> | null; open(): void } = { gate: null, open: () => {} }
		const app = await home(
			storeWith(B60),
			sessionWith((session) => ({
				notes: async () => {
					await held.gate
					return session.notes()
				},
			})),
		)
		await openMain(app, "160")
		await screen.findByTestId("linkage")
		await waitFor(() => expect(formButton().disabled).toBe(false))
		held.gate = new Promise((r) => {
			held.open = r
		})
		await app.user.click(formButton())
		await screen.findByText("Picking the notes…")
		const field = screen.getByLabelText<HTMLInputElement>(/Amount to bridge/)
		await app.user.type(field, "{Backspace}{Backspace}{Backspace}90")
		expect(field.value).toBe("160")
		screen.getByTestId("linkage")
		expect(screen.queryByRole("button", { name: "At most" })).toBeNull()
		held.gate = null
		held.open()
		await waitFor(() => expect(stage()).toBe("waiting"))
		expect(
			app.control
				.state()
				.bridges.map((b) => b.amount)
				.sort(),
		).toEqual([100n, 60n].map((v) => (v * USDC).toString()).sort())
	})

	test.each([
		["its proof fails", "prove", "PROVE_FAILED"],
		["its send's checks fail before the wallet is asked", "submit", "RPC_FAILED"],
	] as const)(
		"a one-note bridge that stops when %s resends nothing frozen: the live form's Submit picks again for the amount typed",
		async (_, op, code) => {
			const app = await home(storeWith(B60))
			await openMain(app, "50")
			await waitFor(() => expect(spends().map(([note]) => note)).toEqual([B.toString()]))
			app.control.failNext(op, code)
			await submit(app)
			await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe(code))
			const field = screen.getByLabelText(/Amount to bridge/)
			await app.user.clear(field)
			await app.user.type(field, "90")
			await waitFor(() => expect(spends().map(([note]) => note)).toEqual([A.toString()]))
			expect(screen.queryByText(/^From the /)).toBeNull()
			expect(within(screen.getByTestId("bridge-form")).queryByRole("button", { name: "Prove again" })).toBeNull()
			await submit(app)
			await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
			const status = (n: bigint) => app.control.state().notes.find((x) => x.commitment === n.toString())?.status
			expect([status(A), status(B)]).toEqual(["spent", "approved"])
			expect(app.control.state().bridges.map((b) => b.amount)).toEqual([(90n * USDC).toString()])
		},
	)
})

describe("the bridge screen, live or frozen", () => {
	test("a refresh while Submit reads its notes leaves the screen on the submitted picks and linkage line, and the send matches them", async () => {
		let grown = false
		const read: { gate: Promise<void> | null; open(): void } = { gate: null, open: () => {} }
		const extra = (n: PoolNoteView): PoolNoteView => ({ ...n, commitment: D, value: 200n * USDC })
		const app = await home(
			storeWith(B60),
			sessionWith((session) => {
				const port = session.batch as NonNullable<Session["batch"]>
				return {
					// Taken at the call, so a read under way keeps the list it started with.
					notes: () => {
						const now = grown
						return session.notes().then((notes) => (now && notes[0] ? [...notes, extra(notes[0])] : notes))
					},
					batch: {
						...port,
						limits: async () => {
							const gate = read.gate
							read.gate = null
							await gate
							return port.limits()
						},
					},
				}
			}),
		)
		await openMain(app, "160")
		await screen.findByTestId("linkage")
		await waitFor(() => expect(formButton().disabled).toBe(false))
		read.gate = new Promise((r) => {
			read.open = r
		})
		await app.user.click(formButton())
		await screen.findByText("Picking the notes…")
		// Balances reads the notes again while Submit's own read is held, and finds one more.
		grown = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
		onTestFinished(() => visibility.mockRestore())
		act(() => void document.dispatchEvent(new Event("visibilitychange", { bubbles: true })))
		await waitFor(() => expect(mainEntry().getByTestId("bridgeable").textContent).toBe("Bridge at most 360 USDC (up to 4 notes)"))
		await app.user.click(sections().getByRole("button", { name: "Bridge" }))
		expect(spends().map(([note]) => note)).toEqual([A.toString(), B.toString()])
		screen.getByTestId("linkage")
		read.open()
		await waitFor(() => expect(stage()).toBe("waiting"))
		const spent = app.control
			.state()
			.notes.filter((n) => n.status === "spent")
			.map((n) => n.commitment)
		expect(spent.sort()).toEqual([A, B].map(String).sort())
	})

	test("an earlier attempt read unconfirmed before the send freezes the screen: no editable amount beside Send again, and the submitted pick shown", async () => {
		const nullifier = nullifierOf(B)
		const store = storeWith(B60)
		createWorld({ chainId: target.l1ChainId, storage: store }).update((s) => {
			s.bridges.push({
				id: `fx-${nullifier.toString(16)}`,
				owner: ACCOUNTS.owner,
				note: B,
				nullifier,
				recipient: ACCOUNTS.aztec,
				label: LABELS.active,
				amount: 50n * USDC,
				state: "pending",
				minedAtAztecBlock: 0,
			})
		})
		// Hidden from the pool's reads until Submit, so the selection still picks its note.
		let shown = false
		const app = await home(
			store,
			sessionWith((session) => ({
				records: async () => (await session.records()).filter((r) => shown || r.nullifier !== nullifier),
			})),
		)
		await openMain(app, "50")
		await waitFor(() => expect(spends().map(([note]) => note)).toEqual([B.toString()]))
		shown = true
		await submit(app)
		await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe("UNCERTAIN"))
		screen.getByRole("button", { name: "Send again" })
		const field = screen.getByLabelText<HTMLInputElement>(/Amount to bridge/)
		await app.user.type(field, "{Backspace}9")
		expect(field.value).toBe("50")
		expect(spends()).toEqual([[B.toString(), labelHex(LABELS.active), "50 USDC", "10 USDC stays in the pool under this label"]])
		expect(app.control.state().sent.l1).toBe(0)
	})

	test("after a stop that picks again, an Aztec account switch moves Into to that account, which Submit then bridges to", async () => {
		const app = renderApp({ store: storeWith(B60) })
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		act(() => app.control.shareSecondAccount())
		await app.user.click(screen.getByTestId("connect-button"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-confirm"))
		await waitFor(() => expect(screen.getAllByTestId("aztec-account")).toHaveLength(2))
		act(() => app.control.selectL1Account("sender"))
		await openMain(app, "50")
		app.control.failNext("prove", "PROVE_FAILED")
		await submit(app)
		await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe("PROVE_FAILED"))

		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const second = screen.getAllByTestId("aztec-account").find((t) => t.dataset.address === ACCOUNTS.aztec2)
		await app.user.click(second as HTMLElement)
		await app.user.click(sections().getByRole("button", { name: "Bridge" }))
		const into = () => within(screen.getByTestId("bridge-form")).getByText("Into (Aztec)").nextElementSibling?.textContent
		await waitFor(() => expect(into()).toContain(shortHex(ACCOUNTS.aztec2)))
		await submit(app)
		await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
		act(() => app.control.advance(6))
		await screen.findByText("Next, you")
		expect(screen.getByText("Into").nextElementSibling?.textContent).toContain(shortHex(ACCOUNTS.aztec2))
	})

	test("while Submit reads its notes, the frozen form names the sender Submit froze, beside its recipient", async () => {
		const reads = heldReads()
		const app = await home(storeWith(B60), reads.patch)
		await openMain(app, "160")
		await screen.findByTestId("linkage")
		await waitFor(() => expect(formButton().disabled).toBe(false))
		reads.hold()
		await app.user.click(formButton())
		await screen.findByText("Picking the notes…")
		expect([fact("Sent from (Ethereum)"), fact("Into (Aztec)")]).toEqual([
			shortHex(ACCOUNTS.sender),
			expect.stringContaining(shortHex(ACCOUNTS.aztec)),
		])
		reads.open()
		await waitFor(() => expect(stage()).toBe("waiting"))
	})

	test("a Submit after a stop that picks again shows its notes being picked, not the earlier stop", async () => {
		const reads = heldReads()
		const app = await home(storeWith(B60), reads.patch)
		await openMain(app, "50")
		app.control.failNext("prove", "PROVE_FAILED")
		await submit(app)
		await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe("PROVE_FAILED"))
		reads.hold()
		await submit(app)
		await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(/Amount to bridge/).readOnly).toBe(true))
		expect(screen.queryByTestId("bridge-failure")).toBeNull()
		screen.getByText("Picking the notes…")
		reads.open()
		await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
	})

	test("a bridge that adopts an earlier record of 40 against a typed 50 shows 40 in the header, the source line and the claim card", async () => {
		const nullifier = nullifierOf(B)
		const store = storeWith(B60)
		createWorld({ chainId: target.l1ChainId, storage: store }).update((s) => {
			s.bridges.push({
				id: `fx-${nullifier.toString(16)}`,
				owner: ACCOUNTS.owner,
				note: B,
				nullifier,
				recipient: ACCOUNTS.aztec,
				label: LABELS.active,
				amount: 40n * USDC,
				l1TxHash: `0x${"ee".repeat(32)}`,
				state: "mined",
				minedAtAztecBlock: 0,
			})
		})
		// Hidden from the pool's reads until Submit, so the selection still picks its note.
		let shown = false
		const unseen = <T extends { nullifier: bigint }>(rs: T[]) => rs.filter((r) => shown || r.nullifier !== nullifier)
		const app = await home(
			store,
			sessionWith((session) => ({
				records: async () => unseen(await session.records()),
				recover: async (recipient) => unseen(await session.recover(recipient)),
			})),
		)
		await openMain(app, "50")
		await waitFor(() => expect(spends().map(([note]) => note)).toEqual([B.toString()]))
		shown = true
		await submit(app)
		act(() => app.control.advance(6))
		await screen.findByText("Next, you")
		expect([screen.getByRole("heading", { level: 2 }).textContent, screen.getByText(/^From the /).textContent, fact("Claim")]).toEqual([
			"40 USDC to Aztec",
			"From the 60 USDC note. 20 stays in the pool under the same label.",
			"40USDC",
		])
		expect(app.control.state().sent.l1).toBe(0)
	})

	test.each([
		["Prove again", "after its proof failed", openFailedProof],
		["Send again", "after an earlier attempt read unconfirmed", openUnconfirmed],
	] as const)(
		"a frozen form's %s %s, once the wallet switched, is refused naming the account it showed, and proves and sends nothing",
		async (button, _, open) => {
			const app = await open()
			const proved = app.attempts.length
			act(() => app.control.selectL1Account("owner"))
			await app.user.click(within(screen.getByTestId("bridge-form")).getByRole("button", { name: button }))
			await screen.findByText(switchBack(ACCOUNTS.sender))
			expect([app.attempts.length, app.control.state().sent.l1]).toEqual([proved, 0])
		},
	)

	test("a frozen form's Prove again after only the network moved is refused naming that network, with no account to switch to", async () => {
		const app = await openFailedProof()
		const proved = app.attempts.length
		act(() => app.control.setL1Chain(target.l1ChainId + 1))
		await app.user.click(within(screen.getByTestId("bridge-form")).getByRole("button", { name: "Prove again" }))
		await screen.findByText(
			`${messageOf("CONTEXT_CHANGED")} Switch your Ethereum wallet back to ${chainName(target.l1ChainId)} to send it.`,
		)
		expect([app.attempts.length, app.control.state().sent.l1]).toEqual([proved, 0])
	})

	test.each(["a note's Send again", "Send the rest"] as const)(
		"on a batch screen, %s once the wallet switched is refused naming the account the screen showed, and proves and sends nothing",
		async (path) => {
			const proving = attempts()
			const app = await home(storeWith(B60, C40), proving.patch)
			await openMain(app, path === "Send the rest" ? "200" : "160")
			app.control.failNext("send", path === "Send the rest" ? "COPIED" : "LOST")
			await submit(app)
			const facts = within(await screen.findByTestId("batch-send-facts"))
			expect(facts.getByText("Sent from (Ethereum)").nextElementSibling?.textContent).toBe(shortHex(ACCOUNTS.sender))
			const [proved, sent] = [proving.seen.length, app.control.state().sent]
			act(() => app.control.selectL1Account("owner"))
			const button =
				path === "Send the rest"
					? await screen.findByRole("button", { name: "Send the 2 notes left" })
					: pickRow(B).getByRole("button", { name: "Send again" })
			await app.user.click(button)
			await screen.findByText(switchBack(ACCOUNTS.sender))
			expect([proving.seen.length, app.control.state().sent]).toEqual([proved, sent])
		},
	)

	test("a stop on the flight view that offers a resend shows the amount, sender and recipient that resend binds", async () => {
		const app = await home(memoryStore())
		await app.user.click(noteRow(A).getByRole("button", { name: "Bridge to Aztec" }))
		await app.user.type(screen.getByLabelText(/Amount to bridge/), "50")
		app.control.failNext("submit", "RPC_FAILED")
		await submit(app)
		const facts = within(await screen.findByTestId("resend-facts"))
		const value = (term: string) => facts.getByText(term).nextElementSibling?.textContent
		expect([value("Amount"), value("Sent from (Ethereum)"), value("Into (Aztec)")]).toEqual([
			"50USDC",
			shortHex(ACCOUNTS.sender),
			expect.stringContaining(shortHex(ACCOUNTS.aztec)),
		])
		screen.getByRole("button", { name: "Prove again" })
	})

	test("an adopted earlier record read reverted by Check again shows the typed amount its Prove again resends, and that resend binds it", async () => {
		const app = await openUnconfirmed(40n * USDC)
		app.revert()
		await app.user.click(screen.getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe("REVERTED"))
		expect([screen.getByRole("heading", { level: 2 }).textContent, screen.getByText(/^From the /).textContent]).toEqual([
			"50 USDC to Aztec",
			"From the 60 USDC note. 10 stays in the pool under the same label.",
		])
		const facts = within(screen.getByTestId("resend-facts"))
		const value = (term: string) => facts.getByText(term).nextElementSibling?.textContent
		expect([value("Amount"), value("Sent from (Ethereum)")]).toEqual(["50USDC", shortHex(ACCOUNTS.sender)])
		await app.user.click(screen.getByRole("button", { name: "Prove again" }))
		await waitFor(() => expect(app.attempts.at(-1)).toEqual({ note: B, amount: 50n * USDC, sender: ACCOUNTS.sender }))
	})
})

describe("an amount beside a send or a claim", () => {
	test("of one note shows in full on the form, the stop that resends it and the claim card, as the resend binds it", async () => {
		const proving = attempts()
		const app = await home(memoryStore(), proving.patch)
		await app.user.click(noteRow(A).getByRole("button", { name: "Bridge to Aztec" }))
		await app.user.type(screen.getByLabelText(/Amount to bridge/), "50.009")
		expect(fact("Stays in the pool")).toBe("49.991USDC")
		app.control.failNext("submit", "RPC_FAILED")
		await submit(app)
		const facts = within(await screen.findByTestId("resend-facts"))
		expect([
			screen.getByRole("heading", { level: 2 }).textContent,
			screen.getByText(/^From the /).textContent,
			facts.getByText("Amount").nextElementSibling?.textContent,
		]).toEqual(["50.009 USDC to Aztec", "From the 100 USDC note. 49.991 stays in the pool under the same label.", "50.009USDC"])
		await app.user.click(screen.getByRole("button", { name: "Prove again" }))
		await waitFor(() => expect(proving.seen.at(-1)).toEqual({ note: A, amount: 50_009_000n, sender: ACCOUNTS.sender }))
		act(() => app.control.advance(6))
		await screen.findByText("Next, you")
		expect(fact("Claim")).toBe("50.009USDC")
	})

	test("of several notes shows in full in the figure, the linkage line, the header and each note's row", async () => {
		const proving = attempts()
		const app = await home(storeWith({ ...B60, value: 60_005_000n }), proving.patch)
		await waitFor(() => expect(mainEntry().getByTestId("bridgeable").textContent).toBe("Bridge at most 160.005 USDC (up to 4 notes)"))
		await openMain(app, "140.003")
		expect((await screen.findByTestId("linkage")).textContent).toContain("20.002 USDC stays in the pool under")
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByTestId("batch-send-facts")
		expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("140.003 USDC to Aztec")
		pickRow(B).getByText("40.003")
		expect(proving.seen.find((a) => a.note === B)?.amount).toBe(40_003_000n)
	})

	test("of a batched note whose record differs from its pick is the record's on its row, in the header and on the claim card", async () => {
		// B's record says 50 of the 60 it was picked for, as a record adopted from another device's bridge of the note would.
		const fifty = <T extends { nullifier: bigint; amount: bigint }>(r: T): T =>
			r.nullifier === nullifierOf(B) ? { ...r, amount: 50n * USDC } : r
		const app = await home(
			storeWith(B60),
			sessionWith((session) => {
				const port = session.batch as NonNullable<Session["batch"]>
				return {
					records: async () => (await session.records()).map(fifty),
					recover: async (recipient) => (await session.recover(recipient)).map(fifty),
					batch: {
						...port,
						submit: async (ps, as, on) =>
							(await port.submit(ps, as, on)).map((o) => (o.record ? { ...o, record: fifty(o.record) } : o)),
					},
				}
			}),
		)
		await openMain(app, "160")
		await submit(app)
		await waitFor(() => expect(stage()).toBe("waiting"))
		expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("150 USDC to Aztec")
		pickRow(B).getByText("50")
		act(() => app.control.advance(6))
		const card = within(await screen.findByTestId("claim-card"))
		expect(card.getByText("Total").nextElementSibling?.textContent).toBe("150 USDC")
		card.getByText("50 USDC")
	})
})

/** The notice a frozen send refused for a changed wallet shows: the account its screen showed, to switch back to. */
const switchBack = (account: string) =>
	`${messageOf("CONTEXT_CHANGED")} Switch your Ethereum wallet back to ${shortHex(account)} to send it.`

/** Every attempt the session is asked to prove: its note, amount and sender. */
function attempts() {
	const seen: { note: bigint; amount: bigint; sender: string }[] = []
	const patch = sessionWith((session) => ({
		prove: (a) => {
			seen.push({ note: a.note, amount: a.amount, sender: a.sender })
			return session.prove(a)
		},
	}))
	return { seen, patch }
}

/** The one-note form for the seeded 100 with 50 typed, stopped by a failed proof on its frozen form. */
async function openFailedProof() {
	const proving = attempts()
	const app = await home(memoryStore(), proving.patch)
	await app.user.click(noteRow(A).getByRole("button", { name: "Bridge to Aztec" }))
	await app.user.type(screen.getByLabelText(/Amount to bridge/), "50")
	app.control.failNext("prove", "PROVE_FAILED")
	await submit(app)
	await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe("PROVE_FAILED"))
	return { ...app, attempts: proving.seen }
}

/**
 * The main form with 50 typed over the 60, whose earlier attempt of `earlier`, hidden from the pool's
 * reads until Submit, reads unconfirmed; `revert` then shows that attempt reverted.
 */
async function openUnconfirmed(earlier = 50n * USDC) {
	const nullifier = nullifierOf(B)
	const store = storeWith(B60)
	createWorld({ chainId: target.l1ChainId, storage: store }).update((s) => {
		s.bridges.push({
			id: `fx-${nullifier.toString(16)}`,
			owner: ACCOUNTS.owner,
			note: B,
			nullifier,
			recipient: ACCOUNTS.aztec,
			label: LABELS.active,
			amount: earlier,
			state: "pending",
			minedAtAztecBlock: 0,
		})
	})
	const proving = attempts()
	let shown = false
	let reverted = false
	const app = await home(store, (s) =>
		proving.patch(
			sessionWith((session) => ({
				records: async () =>
					(await session.records())
						.filter((r) => shown || r.nullifier !== nullifier)
						.map((r) => (reverted && r.nullifier === nullifier ? { ...r, step: { error: "REVERTED" as const } } : r)),
			}))(s),
		),
	)
	await openMain(app, "50")
	await waitFor(() => expect(spends().map(([note]) => note)).toEqual([B.toString()]))
	shown = true
	await submit(app)
	await waitFor(() => expect(screen.getByTestId("bridge-failure").dataset.code).toBe("UNCERTAIN"))
	return {
		...app,
		attempts: proving.seen,
		revert: () => {
			reverted = true
		},
	}
}

/** A session whose next `limits` read, once `hold` is called, waits for `open`. */
function heldReads() {
	const read: { gate: Promise<void> | null; open(): void } = { gate: null, open: () => {} }
	const patch = sessionWith((session) => {
		const port = session.batch as NonNullable<Session["batch"]>
		return {
			batch: {
				...port,
				limits: async () => {
					const gate = read.gate
					read.gate = null
					await gate
					return port.limits()
				},
			},
		}
	})
	const hold = () => {
		read.gate = new Promise((r) => {
			read.open = r
		})
	}
	return { patch, hold, open: () => read.open() }
}

/** The value beside a fact's term on screen. */
const fact = (term: string) => screen.getAllByText(term).find((e) => e.tagName === "DT")?.nextElementSibling?.textContent

/** A batch of A and B bridged to claimable, then a reload over the same store, on Balances; `patch` and `build` are the reload's. */
async function reloadedBatch(
	store = storeWith(B60),
	then?: (first: App) => Promise<void>,
	patch?: (s: DataSource) => DataSource,
	build?: { signer: true },
) {
	const first = await home(store)
	await openMain(first, "160")
	await submit(first)
	await waitFor(() => expect(stage()).toBe("waiting"))
	act(() => first.control.advance(6))
	await screen.findByTestId("claim-card")
	await then?.(first)
	first.unmount()
	return home(store, patch, build)
}

const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled
/** The reason a disabled button gives, from the element it names. */
const reasonOf = (b: HTMLElement) => document.getElementById(b.getAttribute("aria-describedby") ?? "")?.textContent

describe("a bridge of several notes", () => {
	test("proving says i of N with each note proved, proving or queued, and that nothing is sent before the wallet asks", async () => {
		let proofs = 0
		const app = await home(
			storeWith(B60, C40),
			sessionWith((session) => ({ prove: (a) => (++proofs === 1 ? session.prove(a) : new Promise(() => {})) })),
		)
		await openMain(app, "200")
		await submit(app)
		const proving = await screen.findByTestId("proving")
		await within(proving).findByText("Proving 2 of 3")
		within(proving).getByText(/Each proof takes about 10 s, and the page may pause/)
		within(proving).getByText("Nothing is sent yet; your Ethereum wallet asks after the last proof.")
		const rows = within(proving).getAllByTestId("pick-row")
		expect(rows.map((r) => [r.dataset.note, within(r).getByText(/^(Proved|Proving|Queued)$/).textContent])).toEqual([
			[A.toString(), "Proved"],
			[B.toString(), "Proving"],
			[C.toString(), "Queued"],
		])
		expect(app.control.state().sent.l1).toBe(0)
	})

	test("the claim card checks the exact total, the recipient, each note's exact amount and label and the fee, and one Aztec transaction claims all", async () => {
		const app = await home(storeWith(B60))
		await openMain(app, "130.009")
		await submit(app)
		await waitFor(() => expect(stage()).toBe("waiting"))
		act(() => app.control.advance(6))
		const card = await screen.findByTestId("claim-card")
		const text = card.textContent ?? ""
		// Each part after the one before it: the total first, then the recipient, each note, and the fee.
		let at = 0
		for (const part of ["Total130.009 USDC", "Into", "100 USDC", "30.009 USDC", "FeeSponsored"]) {
			at = text.indexOf(part, at)
			expect(at, part).toBeGreaterThanOrEqual(0)
		}
		const claimed = within(within(card).getByTestId("claim-notes")).getAllByRole("listitem")
		expect(claimed.map((li) => within(li).getByTitle(/^0x/).title)).toEqual([labelHex(LABELS.bridgeable), labelHex(LABELS.active)])
		within(card).getByText("Your Aztec wallet does not show these amounts: check them here.")
		expect(within(card).queryByText(/It claims/)).toBeNull()
		await app.user.click(within(card).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec, each under its own label.")
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 1 })
	})

	test("after a reload, its records show as one transaction's group, each with its own Open", async () => {
		const store = storeWith(B60)
		const first = await home(store)
		await openMain(first, "160")
		await submit(first)
		await waitFor(() => expect(stage()).toBe("waiting"))
		first.unmount()

		await home(store)
		const group = await screen.findByTestId("bridge-group")
		within(group).getByText("One Ethereum transaction · 2 notes")
		expect(
			within(group)
				.getAllByTestId("bridge-record")
				.map((r) => buttonsOf(r)),
		).toEqual([["Open"], ["Open"]])
	})

	test("after a reload, a batch's ready records claim together in one Aztec transaction", async () => {
		const app = await reloadedBatch()
		await app.user.click(await screen.findByRole("button", { name: "Claim 2 together" }))
		const card = await screen.findByTestId("claim-card")
		await app.user.click(within(card).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec, each under its own label.")
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 1 })
	})

	test("after a reload, the ready records claim now and one not ready yet follows on its own, never holding them", async () => {
		const app = await reloadedBatch(storeWith(B60, C40), async (first) => {
			await first.user.click(screen.getAllByRole("button", { name: "Back to balances" })[0] as HTMLElement)
			await first.user.click(noteRow(C).getByRole("button", { name: "Bridge to Aztec" }))
			await first.user.type(screen.getByLabelText(/Amount to bridge/), "40")
			await submit(first)
			await screen.findByText("Mined: waiting for Aztec to include the message")
		})
		await app.user.click(await screen.findByRole("button", { name: "Claim 3 together" }))
		screen.getByText("From 3 pool notes, in 2 Ethereum transactions.")
		const card = within(await screen.findByTestId("claim-card"))
		card.getByText("It claims 2 of 3 notes.")
		expect(screen.getAllByTestId("pick-row").map((r) => [r.dataset.note, within(r).getByText(/^Bridged/).textContent])).toEqual([
			[C.toString(), "Bridged; waiting for Aztec"],
		])
		await app.user.click(card.getByRole("button", { name: "Claim on Aztec" }))
		await waitFor(() => expect(pickRow(A).queryByText("Claimed")).not.toBeNull())
		expect([B, C].map((n) => pickRow(n).getByText(/^(Claimed|Bridged; waiting for Aztec)$/).textContent)).toEqual([
			"Claimed",
			"Bridged; waiting for Aztec",
		])
		expect(app.control.state().sent.aztec).toBe(1)
		act(() => app.control.advance(6))
		await app.user.click(within(await screen.findByTestId("claim-card")).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec, each under its own label.")
		expect(app.control.state().sent.aztec).toBe(2)
	})

	test("after a reload, Claim together waits while another bridge is under way, and replaces nothing", async () => {
		const app = await reloadedBatch(storeWith(B60, C40))
		app.control.hangNext("prove")
		await app.user.click(noteRow(C).getByRole("button", { name: "Bridge to Aztec" }))
		await app.user.type(screen.getByLabelText(/Amount to bridge/), "40")
		await submit(app)
		await screen.findByTestId("proving")
		await app.user.click(screen.getAllByRole("button", { name: "Back to balances" })[0] as HTMLElement)
		const together = screen.getByRole("button", { name: "Claim 2 together" })
		expect([disabled(together), reasonOf(together)]).toEqual([true, "Finish the bridge in progress first."])
		await app.user.click(together)
		await app.user.click(sections().getByRole("button", { name: "Bridge" }))
		screen.getByTestId("proving")
	})

	test("after a reload, while one record's claim is with the Aztec wallet, another record's Open and Claim together wait, and its screen stays", async () => {
		const app = await reloadedBatch()
		const rows = () => screen.getAllByTestId("bridge-record")
		await app.user.click(within(rows()[0] as HTMLElement).getByRole("button", { name: "Open" }))
		app.control.hangNext("claim")
		await app.user.click(await screen.findByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("Approve the claim in your Aztec wallet")
		await app.user.click(screen.getAllByRole("button", { name: "Back to balances" })[0] as HTMLElement)
		const waiting = [
			within(rows()[1] as HTMLElement).getByRole("button", { name: "Open" }),
			screen.getByRole("button", { name: "Claim 2 together" }),
		]
		expect(waiting.map((b) => [disabled(b), reasonOf(b)])).toEqual([
			[true, "Finish the bridge in progress first."],
			[true, "Finish the bridge in progress first."],
		])
		await app.user.click(within(rows()[0] as HTMLElement).getByRole("button", { name: "Open" }))
		screen.getByText("Approve the claim in your Aztec wallet")
	})

	test("after a reload, a record's Open and Claim together wait while the main form picks its notes, which reads idle", async () => {
		const hold = { on: false }
		const app = await reloadedBatch(
			storeWith(B60, C40),
			undefined,
			sessionWith((session) => {
				const port = session.batch as NonNullable<Session["batch"]>
				return { batch: { ...port, limits: () => (hold.on ? new Promise<never>(() => {}) : port.limits()) } }
			}),
		)
		await openMain(app, "40")
		hold.on = true
		await submit(app)
		await app.user.click(sections().getByRole("button", { name: "Balances" }))
		const open = within(screen.getAllByTestId("bridge-record")[0] as HTMLElement).getByRole("button", { name: "Open" })
		expect([open, screen.getByRole("button", { name: "Claim 2 together" })].map((b) => [disabled(b), reasonOf(b)])).toEqual([
			[true, "Finish the bridge in progress first."],
			[true, "Finish the bridge in progress first."],
		])
	})

	test("a claim still with the Aztec wallet after a sign-out keeps Claim together waiting once signed in again, and nothing else", async () => {
		const app = await reloadedBatch(storeWith(B60, C40))
		await app.user.click(await screen.findByRole("button", { name: "Claim 2 together" }))
		app.control.hangNext("claim")
		await app.user.click(within(await screen.findByTestId("claim-card")).getByRole("button", { name: "Claim on Aztec" }))
		await waitFor(() => expect(pickRow(A).getByText("Claiming")).toBeDefined())
		await app.user.click(sections().getByRole("button", { name: "Balances" }))
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		const together = await screen.findByRole("button", { name: "Claim 2 together" })
		expect([disabled(together), reasonOf(together)]).toEqual([true, messageOf("CLAIM_BUSY")])
		const bridge = () => mainEntry().getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
		await waitFor(() => expect(bridge().disabled).toBe(false))
		expect(disabled(noteRow(C).getByRole("button", { name: "Bridge to Aztec" }))).toBe(false)
	})

	test("a batch whose wallet has not answered says so, and not that it was sent", async () => {
		const app = await home(storeWith(B60))
		await openMain(app, "160")
		app.control.hangNext("send")
		await submit(app)
		await screen.findByText("Your Ethereum wallet has the bridge")
		expect(screen.queryByText(/^Sent/)).toBeNull()
	})

	/** The sessions with a batch send that never reaches its handoff, so the run holds once its proofs are made. */
	const unsent = (sessions: DataSource["sessions"]): DataSource["sessions"] => ({
		...sessions,
		open: async (a) => {
			const session = await sessions.open(a)
			return session.batch ? { ...session, batch: { ...session.batch, submit: () => new Promise(() => {}) } } : session
		},
	})

	// Fails if a batch the local dev account sends tells the user their wallet will ask, or has it, or counts notes a
	// send may leave out.
	test.each([
		["while it proves", "prove", "Nothing is sent yet; the local dev account sends after the last proof."],
		["once its proofs are made", "handoff", "Any transaction this run still sends comes from the local dev account."],
		["while it sends", "send", "The local dev account is sending the bridge"],
	] as const)("a batch from the local dev account asks no one to approve it, %s", async (_when, hang, said) => {
		const dev = { address: "0x00000000000000000000000000000000000000aA" as const, ready: async () => {} }
		const app = renderApp({
			store: storeWith(B60),
			patch: (s) => ({ ...s, l1: { ...s.l1, demo: dev }, ...(hang === "handoff" ? { sessions: unsent(s.sessions) } : {}) }),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		await openMain(app, "160")
		await app.user.click(screen.getByRole("button", { name: "Send from the local dev account" }))
		await screen.findByTestId("demo-sender")
		if (hang !== "handoff") app.control.hangNext(hang)
		await submit(app)
		await screen.findByText(said)
		expect(screen.queryByText(/your Ethereum wallet/i)).toBeNull()
	})

	// Fails if a batch's caption once its proofs are made counts the picked notes, or promises a send: the send leaves
	// out any bridged since, and a wallet that changes before the handoff stops the run with nothing sent.
	test("a batch with its proofs made promises no send, also once the Aztec wallet disconnects before its handoff", async () => {
		const app = await home(storeWith(B60), (s) => ({ ...s, sessions: unsent(s.sessions) }))
		await openMain(app, "160")
		await submit(app)
		const caption = "Any transaction this run still sends needs your Ethereum wallet's approval."
		await screen.findByText(caption)
		act(() => app.control.disconnectAztec())
		screen.getByText(caption)
		expect(screen.queryByText(/will ask you to send/)).toBeNull()
	})

	test("after a reload, records still pending at the RPC show as one transaction's group, each note's row keeping its own", async () => {
		const store = storeWith(B60)
		const first = await home(store)
		await openMain(first, "160")
		first.control.failNext("send", "PENDING")
		await submit(first)
		await waitFor(() => expect(stage()).toBe("stopped"))
		first.unmount()

		await home(store)
		const group = await screen.findByTestId("bridge-group")
		within(group).getByText("One Ethereum transaction · 2 notes")
		const rows = within(group).getAllByTestId("bridge-record")
		expect(rows.map((r) => [within(r).getByText(/^Waiting for/).textContent, buttonsOf(r)])).toEqual(
			Array(2).fill(["Waiting for the Ethereum transaction", []]),
		)
		for (const n of [A, B]) noteRow(n).getByTestId("pending-tx")
	})

	test("a claim wait that fails holds back no other note, and that note's Check again waits on it again", async () => {
		let failed = false
		const app = await home(
			storeWith(B60),
			sessionWith((session) => ({
				waitClaimable: (id, signal) => {
					if (failed) return session.waitClaimable(id, signal)
					failed = true
					return Promise.reject(new BridgeFailure("RPC_FAILED"))
				},
			})),
		)
		await openMain(app, "160")
		await submit(app)
		await waitFor(() => expect(app.control.state().sent.l1).toBe(1))
		act(() => app.control.advance(6))
		await waitFor(() => expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note"]))
		pickRow(A).getByText("Bridged; could not check Aztec")
		within(screen.getByRole("alert")).getByText("Every note went through; check again before claiming")
		await app.user.click(pickRow(A).getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(stage()).toBe("claimable"))
		await waitFor(() => expect(screen.queryByText(/It claims/)).toBeNull())
		await app.user.click(within(screen.getByTestId("claim-card")).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec, each under its own label.")
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 1 })
	})

	// Fails if a note whose bridge a batch pick proves, read behind by the pool, gets a row that starts a new bridge of it,
	// or a Balances Check again that replaces the batch screen: that screen holds the note's bridge verified.
	test("notes a batch pick holds bridged keep the batch screen from their rows while the pool reads them behind", async () => {
		let lagging = false
		const behind = (n: bigint) => n === nullifierOf(A) || n === nullifierOf(B)
		const app = await home(
			storeWith(B60),
			sessionWith((session) => ({
				records: async () => {
					const all = await session.records()
					if (!lagging) return all
					return all.flatMap((r) => {
						if (r.nullifier === nullifierOf(B)) return []
						if (r.nullifier !== nullifierOf(A)) return [r]
						return [{ id: r.id, nullifier: r.nullifier, recipient: r.recipient, amount: r.amount, step: "submitted" as const }]
					})
				},
				recover: async (to) => (await session.recover(to)).filter((r) => !lagging || !behind(r.nullifier)),
				notes: async () =>
					(await session.notes()).map((n) =>
						lagging && (n.commitment === A || n.commitment === B) ? { ...n, status: "approved" as const } : n,
					),
			})),
		)
		await openMain(app, "160")
		await submit(app)
		await waitFor(() => expect(stage()).toBe("waiting"))
		lagging = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(B).getByText("Bridge in progress"))
		expect(noteRow(B).queryByRole("button", { name: "Bridge to Aztec" })).toBeNull()
		const main = mainEntry().getByRole("button", { name: "Bridge to Aztec" })
		expect([disabled(main), reasonOf(main)]).toEqual([
			true,
			"A note listed here has a bridge on the bridge screen. Finish it there first.",
		])
		await waitFor(() => noteRow(A).getByText("We can't see your transaction yet"))
		await app.user.click(noteRow(A).getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(stage()).toBe("waiting"))
		expect(screen.queryByText("We can't see your transaction yet")).toBeNull()
	})

	// Fails if a Balances Check again on a note whose batch pick could not read Aztec does nothing: the pick offers Check
	// again, and the row's press is that pick's.
	test("a Balances Check again on a note whose batch pick could not read Aztec checks that pick", async () => {
		let failed = false
		let lagging = false
		const app = await home(
			storeWith(B60),
			sessionWith((session) => ({
				waitClaimable: (id, signal) => {
					if (failed) return session.waitClaimable(id, signal)
					failed = true
					return Promise.reject(new BridgeFailure("RPC_FAILED"))
				},
				records: async () =>
					(await session.records()).map((r) =>
						lagging && r.nullifier === nullifierOf(A)
							? { id: r.id, nullifier: r.nullifier, recipient: r.recipient, amount: r.amount, step: "submitted" as const }
							: r,
					),
				recover: async (to) => (await session.recover(to)).filter((r) => !lagging || r.nullifier !== nullifierOf(A)),
				notes: async () =>
					(await session.notes()).map((n) => (lagging && n.commitment === A ? { ...n, status: "approved" as const } : n)),
			})),
		)
		await openMain(app, "160")
		await submit(app)
		await waitFor(() => expect(app.control.state().sent.l1).toBe(1))
		act(() => app.control.advance(6))
		await waitFor(() => pickRow(A).getByText("Bridged; could not check Aztec"))
		const before = stage()
		lagging = true
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await waitFor(() => noteRow(A).getByText("We can't see your transaction yet"))
		lagging = false
		await app.user.click(noteRow(A).getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(stage()).toBe("claimable"))
		expect(before).not.toBe("claimable")
	})

	test("after a claim fails, a retried claim that may have gone out shows as pending, not as the old failure", async () => {
		const app = await home(storeWith(B60))
		await openMain(app, "160")
		await submit(app)
		await waitFor(() => expect(stage()).toBe("waiting"))
		act(() => app.control.advance(6))
		app.control.failNext("claim", "REVERTED")
		await app.user.click(within(await screen.findByTestId("claim-card")).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The claim reverted")
		app.control.failNext("claim", "UNCONFIRMED")
		await app.user.click(screen.getByRole("button", { name: "Claim 2 notes" }))
		await waitFor(() => expect(stage()).toBe("pending"))
		screen.getByText("Aztec has not included the claim yet")
		expect(screen.queryByRole("alert")).toBeNull()
	})
})

describe("a bridge of several notes the page's signer verdict holds", () => {
	const SIGNER = { signer: true } as const
	const signerStop = () => within(screen.getByTestId("signer-stop"))
	/** Check again on the stop line, once the signer passes again, until the line goes. */
	async function passAgain(app: App) {
		app.control.failSigner(null)
		await app.user.click(signerStop().getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(screen.queryByTestId("signer-stop")).toBeNull())
	}

	// Fails if a batch whose claim the signer refused still shows a claim card or button while the verdict stands, asks a
	// wallet on another network to switch for it, or does not give the claim back once Check again passes.
	test("a claim the signer refused shows its words and the stop line, and no claim card or button until a check passes", async () => {
		const app = await home(storeWith(B60), undefined, SIGNER)
		await openMain(app, "160")
		await submit(app)
		await waitFor(() => expect(stage()).toBe("waiting"))
		act(() => app.control.advance(6))
		app.control.failSigner("SIGNER_UNTRUSTED")
		await app.user.click(within(await screen.findByTestId("claim-card")).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText(messageOf("SIGNER_UNTRUSTED"))
		expect([stage(), screen.getByTestId("signer-stop").dataset.kind]).toEqual(["stopped", "untrusted"])
		expect(screen.queryByTestId("claim-card")).toBeNull()
		expect(screen.queryAllByRole("button", { name: /^Claim/ })).toEqual([])
		expect(app.control.state().sent.aztec).toBe(0)
		act(() => app.control.setL1Chain(target.l1ChainId + 1))
		await waitFor(() => expect(screen.queryByText(/Your Ethereum wallet is on another network/)).toBeNull())
		expect(screen.queryByTestId("switch-network")).toBeNull()
		act(() => app.control.setL1Chain(target.l1ChainId))
		await passAgain(app)
		expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 2 notes"])
	})

	// Fails if a batch the signer stopped, which turns claimable again once another of its notes comes ready, shows a claim
	// card while the verdict stands, or Balances opens its Claim together; or if a pass does not give both back.
	test("a batch claimable again as a note comes ready shows no claim card or Claim together until a check passes", async () => {
		const app = await reloadedBatch(
			storeWith(B60, C40),
			async (first) => {
				await first.user.click(screen.getAllByRole("button", { name: "Back to balances" })[0] as HTMLElement)
				await first.user.click(noteRow(C).getByRole("button", { name: "Bridge to Aztec" }))
				await first.user.type(screen.getByLabelText(/Amount to bridge/), "40")
				await submit(first)
				await screen.findByText("Mined: waiting for Aztec to include the message")
			},
			undefined,
			SIGNER,
		)
		await app.user.click(await screen.findByRole("button", { name: "Claim 3 together" }))
		app.control.failSigner("SIGNER_UNTRUSTED")
		await app.user.click(within(await screen.findByTestId("claim-card")).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText(messageOf("SIGNER_UNTRUSTED"))
		act(() => app.control.advance(6))
		await waitFor(() => expect(stage()).toBe("claimable"))
		expect(screen.queryByTestId("claim-card")).toBeNull()
		expect(app.control.state().sent.aztec).toBe(0)
		await app.user.click(screen.getAllByRole("button", { name: "Back to balances" })[0] as HTMLElement)
		const together = () => screen.getByRole("button", { name: "Claim 3 together" })
		expect([disabled(together()), reasonOf(together())]).toEqual([true, signerReason({ kind: "untrusted", code: "SIGNER_UNTRUSTED" })])
		await passAgain(app)
		expect(disabled(together())).toBe(false)
		await app.user.click(together())
		await app.user.click(within(await screen.findByTestId("claim-card")).getByRole("button", { name: "Claim on Aztec" }))
		await screen.findByText("The funds are on Aztec, each under its own label.")
		expect(app.control.state().sent.aztec).toBe(1)
	})

	// Fails if a batch stopped before a spend by the signer still shows a send or a claim while the verdict stands, even a
	// claim that comes ready later, if the screen leaves out what stays where, or if a pass does not give both back.
	test("a send of the rest the signer refused leaves no send or claim, through its notes' reads, until a check passes", async () => {
		const app = await home(storeWith(B60, C40), undefined, SIGNER)
		await openMain(app, "200")
		app.control.failNext("send", "COPIED")
		await submit(app)
		app.control.failSigner("SIGNER_UNTRUSTED")
		await app.user.click(await screen.findByRole("button", { name: "Send the 2 notes left" }))
		const alert = () => within(screen.getByRole("alert"))
		await waitFor(() => alert().getByText(messageOf("SIGNER_UNTRUSTED")))
		// The refused send of the rest sent nothing, so its notes read Not sent, not the earlier batch's Reverted.
		await waitFor(() => expect([B, C].map((n) => pickRow(n).getByText(/^Not sent/).textContent)).toEqual(["Not sent", "Not sent"]))
		expect(alert().getByTestId("batch-held").textContent).toBe(
			"Its notes left to send stay in the pool. Its notes waiting for Aztec or ready to claim stay unclaimed, and can be picked up again from your bridge-keys signature and the chain.",
		)
		act(() => app.control.advance(6))
		await waitFor(() => expect(pickRow(A).getByText("Ready to claim")).toBeDefined())
		expect(screen.queryByTestId("batch-actions")).toBeNull()
		expect(screen.queryAllByRole("button", { name: /^(Claim|Send)/ })).toEqual([])
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 0 })
		await passAgain(app)
		expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note", "Send the 2 notes left"])
	})

	// Fails if the verdict beside unconfirmed notes offers their Send again, or drops what is unconfirmed about them along
	// with the warning about sending twice, or if a pass does not give their Send again back.
	test("a claim the signer refused beside unconfirmed notes leaves only their Check again until a check passes", async () => {
		const app = await home(storeWith(B60, C40), undefined, SIGNER)
		await openMain(app, "200")
		app.control.failNext("send", "COPIED")
		await submit(app)
		act(() => app.control.advance(6))
		await waitFor(() => expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note", "Send the 2 notes left"]))
		app.control.failNext("send", "LOST")
		await app.user.click(screen.getByRole("button", { name: "Send the 2 notes left" }))
		await waitFor(() =>
			expect([B, C].map((n) => pickRow(n).getByText("Unconfirmed").textContent)).toEqual(["Unconfirmed", "Unconfirmed"]),
		)
		app.control.failSigner("SIGNER_UNTRUSTED")
		await app.user.click(screen.getByRole("button", { name: "Claim 1 note" }))
		const alert = () => within(screen.getByRole("alert"))
		await waitFor(() => alert().getByText(messageOf("SIGNER_UNTRUSTED")))
		expect(alert().getByTestId("batch-held").textContent).toBe(
			"Its notes waiting for Aztec or ready to claim stay unclaimed, and can be picked up again from your bridge-keys signature and the chain. Check again only reads, and sends nothing.",
		)
		alert().getByText(messageOf("UNCERTAIN"))
		expect(alert().queryByText(UNCERTAIN_WORST_CASE)).toBeNull()
		const rowButtons = (n: bigint) =>
			buttonsOf(screen.getAllByTestId("pick-row").find((r) => r.dataset.note === n.toString()) as HTMLElement)
		expect([B, C].map(rowButtons)).toEqual([["Check again"], ["Check again"]])
		expect(screen.queryByTestId("batch-actions")).toBeNull()
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 0 })
		await passAgain(app)
		expect([B, C].map(rowButtons)).toEqual([
			["Check again", "Send again"],
			["Check again", "Send again"],
		])
		alert().getByText(UNCERTAIN_WORST_CASE)
		expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note"])
	})
})

/** The batch stepper's Prove, Send and Claim, by status. */
const batchSteps = () =>
	within(screen.getByRole("list", { name: "Bridge steps" }))
		.getAllByRole("listitem")
		.map((li) => li.dataset.status)

type LateKind = "open" | "pending" | "mined" | "unread" | "bridge" | "spent" | "every-unread" | "fails"

/**
 * A journal record of `kind` for note A (for A and B with `every-unread`) that the page first reads at the batch run, as
 * from another tab: the selection takes A as approved, and the run's journal read finds the record. `spent` reads A spent
 * from then on; `fails` fails that read. `bridge` is a mined bridge of A in the world from the start, which the pool
 * lists while it still reads A approved; `store` holds it.
 */
function lateRecord(kind: LateKind) {
	const store = storeWith(B60)
	if (kind === "bridge") {
		const nullifier = nullifierOf(A)
		createWorld({ chainId: target.l1ChainId, storage: store }).update((s) => {
			s.bridges.push({
				id: `fx-${nullifier.toString(16)}`,
				owner: ACCOUNTS.owner,
				note: A,
				nullifier,
				recipient: ACCOUNTS.aztec,
				label: LABELS.bridgeable,
				amount: 100n * USDC,
				l1TxHash: `0x${"ab".repeat(32)}`,
				state: "mined",
				minedAtAztecBlock: 0,
			})
		})
	}
	const armed = { on: false, spent: false }
	const hash = `0x${"ab".repeat(32)}` as const
	const of = (note: bigint, amount: bigint): BridgeRecordView => ({
		id: `late-${note}`,
		nullifier: nullifierOf(note),
		recipient: ACCOUNTS.aztec,
		amount,
		step: kind === "unread" || kind === "every-unread" ? { error: "MINED_UNREAD" } : "submitted",
		...(kind === "open" || kind === "spent" ? {} : { l1TxHash: hash }),
	})
	const late = kind === "every-unread" ? [of(A, 100n * USDC), of(B, 60n * USDC)] : [of(A, 100n * USDC)]
	const patch = sessionWith((session) => ({
		records: async () => {
			if (!armed.on) return session.records()
			if (kind === "fails") throw new BridgeFailure("RPC_FAILED")
			if (kind === "bridge") return session.records()
			armed.spent = kind === "spent"
			return [...(await session.records()), ...late]
		},
		notes: async () => (await session.notes()).map((n) => (armed.spent && n.commitment === A ? { ...n, status: "spent" as const } : n)),
		l1TxState: async (h) => (armed.on && (kind === "pending" || kind === "mined") ? kind : session.l1TxState(h)),
	}))
	return { armed, hash, patch, store }
}

describe("a bridge of several notes that did not all go through", () => {
	// Fails if a batch whose one transaction reverted says nothing was sent: it went out and paid its gas, and its notes
	// stay in the pool. A batch the wallet declined sent nothing, and its notes read Not sent.
	test.each([
		["reverted", "REVERTED", "The Ethereum transaction reverted", "Reverted", 1],
		["the wallet declined", "REJECTED", "Nothing was sent", "Not sent", 0],
	] as const)(
		"a batch whose transaction %s (%s) is titled %s, its notes read %s, and they go again as the notes left",
		async (_how, fault, title, badge, sent) => {
			const app = await home(storeWith(B60, C40))
			await openMain(app, "200")
			app.control.failNext("send", fault)
			await submit(app)
			const alert = within(await screen.findByRole("alert"))
			await waitFor(() => alert.getByText(title))
			expect([A, B, C].map((n) => pickRow(n).getByText(/^(Reverted|Not sent)/).textContent)).toEqual([badge, badge, badge])
			expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Send the 3 notes left"])
			expect(app.control.state().sent.l1).toBe(sent)
		},
	)

	// Fails if a batch the journal stopped before its first proof shows a step done or failed that never ran, a title
	// that is false for its picks, or a pick without its own words: it proved and sent nothing, and each placed pick says
	// what its record says, in that code's words.
	test.each([
		["an open record", "open", "160", "Nothing new was sent", "Unconfirmed", ["todo", "todo", "todo"], "UNCERTAIN", false],
		[
			"a transaction pending at the RPC",
			"pending",
			"160",
			"Nothing new was sent",
			IN_FLIGHT_STATE,
			["todo", "todo", "todo"],
			"IN_FLIGHT",
			true,
		],
		// Our own hash mined while its event is not read yet waits as one pending does, and its words say both.
		[
			"our own transaction mined, its event not read yet",
			"mined",
			"160",
			"Nothing new was sent",
			IN_FLIGHT_STATE,
			["todo", "todo", "todo"],
			"IN_FLIGHT",
			true,
		],
		[
			"a transaction gone through, unread",
			"unread",
			"160",
			"Not every note went through",
			"Unconfirmed",
			["todo", "todo", "todo"],
			"MINED_UNREAD",
			true,
		],
		[
			"a listed bridge",
			"bridge",
			"160",
			"Not every note went through",
			"Bridged; waiting for Aztec",
			["todo", "todo", "current"],
			null,
			false,
		],
		[
			"a note spent since",
			"spent",
			"160",
			"Nothing new was sent",
			"Spent elsewhere",
			["todo", "todo", "todo"],
			"CONSUMED_ELSEWHERE",
			false,
		],
		[
			"every note gone through, unread",
			"every-unread",
			"160",
			"Every note went through; check again before claiming",
			"Unconfirmed",
			["todo", "todo", "todo"],
			"MINED_UNREAD",
			true,
		],
	] as const)(
		"a batch the journal stops before its proofs on %s says only what is so",
		async (_name, kind, amount, title, badge, steps, code, hashed) => {
			const { seen, patch: counted } = counting()
			const late = lateRecord(kind)
			const app = await home(late.store, (s) => late.patch(counted(s)))
			await openMain(app, amount)
			late.armed.on = true
			await submit(app)
			const alert = within(await screen.findByRole("alert"))
			await waitFor(() => alert.getByText(title))
			expect([pickRow(A).getByText(badge).textContent, batchSteps()]).toEqual([badge, steps])
			if (code !== null) alert.getByText(messageOf(code))
			if (code === "IN_FLIGHT") alert.getByText(/waiting to be mined, or was just mined and the page has not read its result yet/)
			if (hashed) expect(alert.getAllByText(late.hash).length).toBeGreaterThan(0)
			screen.getByText("From 2 pool notes.")
			expect([seen.proved, app.control.state().sent.l1]).toEqual([[], 0])
		},
	)

	// Fails if the steps or the title of a batch that stops in the ordinary ways change: a failed journal read and a
	// failed proof stop at Prove, and a declined send at Send, each under its own title.
	test.each([
		["its journal read fails", "fails", null, "The bridge stopped", ["failed", "todo", "todo"]],
		["its first proof fails", null, ["prove", "PROVE_FAILED"], "The bridge stopped", ["failed", "todo", "todo"]],
		["the wallet declines its send", null, ["send", "REJECTED"], "Nothing was sent", ["done", "failed", "todo"]],
	] as const)("a batch whose %s keeps its steps and title", async (_name, kind, fault, title, steps) => {
		const late = lateRecord(kind ?? "open")
		const app = await home(storeWith(B60), kind ? late.patch : undefined)
		await openMain(app, "160")
		if (kind) late.armed.on = true
		if (fault) app.control.failNext(fault[0], fault[1])
		await submit(app)
		const alert = within(await screen.findByRole("alert"))
		await waitFor(() => alert.getByText(title))
		expect([[A, B].map((n) => pickRow(n).getByText("Not sent").textContent), batchSteps()]).toEqual([["Not sent", "Not sent"], steps])
	})

	// Fails if a revert's stop says the note is unspent, and invites proving again, once the note's own reading says
	// otherwise: its line shows where the note stands, and the stop says only that the transaction reverted.
	test.each(["exiting", "spent", "approved"] as const)(
		"a one-note run that reverts, its note then read %s, says only what is so",
		async (status) => {
			let after = false
			const app = await home(
				storeWith(B60),
				sessionWith((session) => ({
					notes: async () => (await session.notes()).map((n) => (after && n.commitment === B ? { ...n, status } : n)),
				})),
			)
			await openMain(app, "160")
			app.control.failNext("send", "COPIED")
			await submit(app)
			const rest = await screen.findByRole("button", { name: /^Send the/ })
			after = true
			app.control.failNext("send", "REVERTED")
			await app.user.click(rest)
			const alert = within(await screen.findByRole("alert"))
			const [says, not] =
				status === "approved" ? [messageOf("REVERTED"), REVERTED_READ_SINCE] : [REVERTED_READ_SINCE, messageOf("REVERTED")]
			await waitFor(() => alert.getByText(says))
			expect(alert.queryByText(not)).toBeNull()
		},
	)

	test("claims the bridged note and sends only the unsent ones, and an unconfirmed note never holds back the claim", async () => {
		const { seen, patch } = counting()
		const app = await home(storeWith(B60, C40), patch)
		await openMain(app, "200")
		app.control.failNext("send", "COPIED")
		await submit(app)
		const alert = await screen.findByRole("alert")
		within(alert).getByText("Not every note went through")
		expect([pickRow(A), pickRow(B), pickRow(C)].map((r) => r.getByText(/^(Bridged|Reverted)/).textContent)).toEqual([
			"Bridged; waiting for Aztec",
			"Reverted",
			"Reverted",
		])
		act(() => app.control.advance(6))
		await waitFor(() => expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note", "Send the 2 notes left"]))
		screen.getByText("It claims 1 of 3 notes.")
		expect(screen.queryByRole("button", { name: "Send again" })).toBeNull()

		app.control.failNext("send", "LOST")
		await app.user.click(screen.getByRole("button", { name: "Send the 2 notes left" }))
		await waitFor(() => expect(pickRow(C).getByText("Unconfirmed")).toBeDefined())
		expect(seen.proved).toEqual([A, B, C, B, C])
		pickRow(B).getByText("Unconfirmed")
		for (const n of [B, C])
			expect(buttonsOf(screen.getAllByTestId("pick-row").find((r) => r.dataset.note === n.toString()) as HTMLElement)).toEqual([
				"Check again",
				"Send again",
			])
		expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note"])
		await app.user.click(screen.getByRole("button", { name: "Claim 1 note" }))
		await waitFor(() => expect(pickRow(A).getByText("Claimed")).toBeDefined())
		// A lost wallet request never reaches the fixture chain, so only the first send counts.
		expect(app.control.state().sent).toEqual({ l1: 1, aztec: 1 })
		pickRow(B).getByText("Unconfirmed")
	})

	test("an unconfirmed note's Check again only reads, and Send again resends that note alone with the override", async () => {
		const { seen, patch } = counting()
		const app = await home(storeWith(B60), patch)
		await openMain(app, "160")
		app.control.failNext("send", "LOST")
		await submit(app)
		const alert = await screen.findByRole("alert")
		within(alert).getByText(UNCERTAIN_WORST_CASE)
		expect(screen.queryByTestId("batch-actions")).toBeNull()
		await app.user.click(pickRow(A).getByRole("button", { name: "Check again" }))
		await act(() => new Promise((r) => setTimeout(r, 20)))
		pickRow(A).getByText("Unconfirmed")
		expect(seen.proved).toEqual([A, B])

		await app.user.click(pickRow(B).getByRole("button", { name: "Send again" }))
		await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
		expect(seen.options).toEqual([{ acceptUncertain: true }])
		expect(seen.proved).toEqual([A, B, B])
		expect(app.control.state().bridges.find((b) => b.state === "mined")?.amount).toBe((60n * USDC).toString())
	})

	// Fails if a note placed unconfirmed by an earlier record at another amount or into another Aztec account sends, on its
	// Send again, the amount it was picked for or the batch's account, shows those beside its button or on the screen it
	// opens, or is claimed into any account but the one it went to: bridge-core repeats an uncertain attempt only at its
	// own intent, so any other send proves for nothing. The batch's own claim never carries it: it leaves the batch.
	test.each([
		["another amount into the batch's account", 70n * USDC, "aztec"],
		["the picked amount into another account", 100n * USDC, "aztec2"],
	] as const)(
		"a note placed unconfirmed by an earlier record at %s: its Send again repeats that record and claims there",
		async (_, amount, who) => {
			const earlier: BridgeRecordView = {
				id: "earlier",
				nullifier: nullifierOf(A),
				recipient: ACCOUNTS[who],
				amount,
				step: "submitted",
			}
			let journalled = false
			let gate: Promise<void> | null = null
			let release = () => {}
			const sent: { amount: bigint; recipient: string }[] = []
			const app = await homeSharing(
				storeWith(B60),
				sessionWith((session) => ({
					records: async () => [...(await session.records()), ...(journalled ? [earlier] : [])],
					prove: async (a) => {
						await gate
						return session.prove(a)
					},
					submit: (p, a, on, o) => {
						sent.push({ amount: a.amount, recipient: a.recipient })
						return session.submit(p, a, on, o)
					},
				})),
			)
			await openMain(app, "160")
			journalled = true
			await submit(app)
			await waitFor(() => within(screen.getByRole("alert")).getByText("Nothing new was sent"))
			expect(within(screen.getByTestId("batch-send-facts")).getByText("Into (Aztec)").nextElementSibling?.textContent).toContain(
				shortHex(ACCOUNTS.aztec),
			)
			pickRow(A).getByText(RESENDS_EARLIER)
			const facts = within(pickRow(A).getByTestId("resend-facts"))
			expect(facts.getByText("Amount").nextElementSibling?.textContent).toBe(`${amount / USDC}USDC`)
			expect(facts.getByText("Into (Aztec)").nextElementSibling?.textContent).toContain(shortHex(ACCOUNTS[who]))
			expect(pickRow(B).queryByTestId("resend-facts")).toBeNull()
			journalled = false
			gate = new Promise((r) => {
				release = r
			})
			await app.user.click(pickRow(A).getByRole("button", { name: "Send again" }))
			await waitFor(() => expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(`${amount / USDC} USDC to Aztec`))
			release()
			await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
			expect(sent).toEqual([{ amount, recipient: ACCOUNTS[who] }])
			act(() => app.control.advance(6))
			await app.user.click(await screen.findByRole("button", { name: "Claim on Aztec" }))
			await waitFor(() => expect(screen.getByTestId("bridge-screen").dataset.step).toBe("claimed"))
			const into = app.control.state().balances.filter((b) => b.value === amount.toString())
			expect(into.map((b) => b.owner)).toEqual([ACCOUNTS[who]])
		},
	)

	// Fails if a note placed unconfirmed by an earlier record keeps that record once its Check again reads none: its row
	// would still show it, and its Send again repeat an attempt the journal no longer holds, where a one-note stop read
	// so sends the form's own.
	test("a note whose earlier record is gone on its Check again shows it no more, and its Send again sends the note's own", async () => {
		const earlier: BridgeRecordView = {
			id: "earlier",
			nullifier: nullifierOf(A),
			recipient: ACCOUNTS.aztec,
			amount: 70n * USDC,
			step: "submitted",
		}
		let journalled = false
		const sent: { amount: bigint; recipient: string }[] = []
		const app = await home(
			storeWith(B60),
			sessionWith((session) => ({
				records: async () => [...(await session.records()), ...(journalled ? [earlier] : [])],
				submit: (p, a, on, o) => {
					sent.push({ amount: a.amount, recipient: a.recipient })
					return session.submit(p, a, on, o)
				},
			})),
		)
		await openMain(app, "160")
		journalled = true
		await submit(app)
		await waitFor(() => pickRow(A).getByTestId("resend-facts"))
		journalled = false
		await app.user.click(pickRow(A).getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(pickRow(A).queryByTestId("resend-facts")).toBeNull())
		pickRow(A).getByText("Unconfirmed")
		await app.user.click(pickRow(A).getByRole("button", { name: "Send again" }))
		await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
		expect(sent).toEqual([{ amount: 100n * USDC, recipient: ACCOUNTS.aztec }])
	})

	// Fails if a pick's Check again asks the chain for the batch's Aztec account once the journal no longer holds its
	// earlier record: an attempt into another account that went through would read as the note spent elsewhere.
	test("an unconfirmed note's Check again, its earlier record gone, looks for its bridge in that record's own account", async () => {
		const earlier: BridgeRecordView = {
			id: "earlier",
			nullifier: nullifierOf(A),
			recipient: ACCOUNTS.aztec2,
			amount: 100n * USDC,
			step: "submitted",
		}
		let now: "hidden" | "open" | "landed" = "hidden"
		const app = await homeSharing(
			storeWith(B60),
			sessionWith((session) => ({
				records: async () => [...(await session.records()), ...(now === "open" ? [earlier] : [])],
				recover: async (to) => [
					...(await session.recover(to)),
					...(now === "landed" && to === ACCOUNTS.aztec2 ? [{ ...earlier, step: "mined" as const }] : []),
				],
				notes: async () =>
					(await session.notes()).map((n) => (now === "landed" && n.commitment === A ? { ...n, status: "spent" as const } : n)),
			})),
		)
		await openMain(app, "160")
		now = "open"
		await submit(app)
		await waitFor(() => pickRow(A).getByTestId("resend-facts"))
		now = "landed"
		await app.user.click(pickRow(A).getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(pickRow(A).queryByText("Unconfirmed")).toBeNull())
		expect(pickRow(A).queryByText("Spent elsewhere")).toBeNull()
		expect(screen.getAllByTestId("pick-row").find((r) => r.dataset.note === A.toString())?.dataset.state).toBe("bridged")
	})

	// Fails if a note left unconfirmed by a run that sent nothing, its reading failed, offers Send again: what may be out
	// is not known, and the run's own amount and account are a guess bridge-core may refuse after the proof. Its state is
	// the note's, not known yet, whatever stopped the run before its handoff; a good reading then places it.
	test.each(["UNCERTAIN", "RPC_FAILED"] as const)(
		"a run stopped before its handoff (%s), its notes' reading failed, offers Check again alone until one reads",
		async (code) => {
			const earlier: BridgeRecordView = {
				id: "earlier",
				nullifier: nullifierOf(A),
				recipient: ACCOUNTS.aztec,
				amount: 70n * USDC,
				step: "submitted",
			}
			let journalled = false
			let failing = false
			const app = await home(
				storeWith(B60),
				sessionWith((session) => {
					const port = session.batch as NonNullable<Session["batch"]>
					return {
						records: async () => {
							if (failing) throw new BridgeFailure("RPC_FAILED")
							return [...(await session.records()), ...(journalled ? [earlier] : [])]
						},
						batch: {
							...port,
							submit: async () => {
								journalled = true
								failing = true
								throw new BridgeFailure(code)
							},
						},
					}
				}),
			)
			await openMain(app, "160")
			await submit(app)
			await waitFor(() => expect([A, B].map((n) => pickRow(n).queryByText("Not known yet") !== null)).toEqual([true, true]))
			expect(screen.queryAllByRole("button", { name: "Send again" })).toEqual([])
			within(screen.getByRole("alert")).getByText(messageOf("NOTE_UNREAD"))
			failing = false
			await app.user.click(pickRow(A).getByRole("button", { name: "Check again" }))
			await waitFor(() => pickRow(A).getByRole("button", { name: "Send again" }))
			pickRow(A).getByTestId("resend-facts")
			pickRow(B).getByText("Not known yet")
			expect(pickRow(B).queryByRole("button", { name: "Send again" })).toBeNull()
		},
	)

	test("a note whose transaction went through unread says so with its hash and offers Check again, never Send again", async () => {
		const l1TxHash = `0x${"ab".repeat(32)}` as const
		const patch = sessionWith((session) => {
			const batch = session.batch as NonNullable<Session["batch"]>
			return {
				batch: {
					...batch,
					async submit(ps, as, on) {
						const [first, ...rest] = await batch.submit(ps, as, on)
						return [{ note: (first as { note: bigint }).note, outcome: "uncertain", code: "MINED_UNREAD", l1TxHash }, ...rest]
					},
				},
			}
		})
		const app = await home(storeWith(B60), patch)
		await openMain(app, "160")
		await submit(app)
		const alert = await screen.findByRole("alert")
		await within(alert).findByText(messageOf("MINED_UNREAD"))
		within(alert).getByText(l1TxHash)
		within(alert).getByRole("button", { name: "Check again" })
		expect(within(alert).queryByRole("button", { name: "Send again" })).toBeNull()
		expect(within(alert).queryByText(UNCERTAIN_WORST_CASE)).toBeNull()
	})

	test("a batch stopped by one note's earlier transaction names it, and offers no Send again while no note holds it", async () => {
		const l1TxHash = `0x${"ab".repeat(32)}` as const
		let reads = true
		const patch = sessionWith((session) => {
			const batch = session.batch as NonNullable<Session["batch"]>
			return {
				async records() {
					if (!reads) throw new BridgeFailure("RPC_FAILED")
					return session.records()
				},
				batch: {
					...batch,
					async submit() {
						reads = false
						throw new BridgeFailure("MINED_UNREAD", { l1TxHash })
					},
				},
			}
		})
		const app = await home(storeWith(B60), patch)
		await openMain(app, "160")
		await submit(app)
		const alert = await screen.findByRole("alert")
		await within(alert).findByText(messageOf("MINED_UNREAD"))
		within(alert).getByText(l1TxHash)
		expect(within(alert).getAllByRole("button", { name: "Check again" })).toHaveLength(2)
		expect(within(alert).queryByRole("button", { name: "Send again" })).toBeNull()
		expect(within(alert).queryByText(UNCERTAIN_WORST_CASE)).toBeNull()
	})

	test("an unconfirmed note's Send again refused before it starts opens that note's uncertain stop, the refusal below it", async () => {
		const app = await home(storeWith(B60))
		await openMain(app, "160")
		app.control.failNext("send", "LOST")
		await submit(app)
		await screen.findByRole("alert")
		// Refused before its run starts: the wallet moved off the network the batch screen showed.
		act(() => app.control.setL1Chain(1))
		await app.user.click(pickRow(B).getByRole("button", { name: "Send again" }))
		const line = await screen.findByText(/^Your wallet changed; nothing was sent\. Switch your Ethereum wallet back to/)
		const alert = screen.getByRole("alert")
		within(alert).getByText(UNCERTAIN_WORST_CASE)
		expect(buttonsOf(alert)).toEqual(["Check again", "Send again"])
		expect(alert.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect(app.control.state().sent.l1).toBe(0)
	})

	test("with a note ready to claim it offers the network switch, and its Send the rest waits while that claim is out", async () => {
		const app = await home(storeWith(B60, C40))
		await openMain(app, "200")
		app.control.failNext("send", "COPIED")
		await submit(app)
		act(() => app.control.advance(6))
		await waitFor(() => expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note", "Send the 2 notes left"]))
		act(() => app.control.setL1Chain(1))
		await app.user.click(await screen.findByRole("button", { name: "Switch to the local chain (31337)" }))
		await waitFor(() => expect(screen.queryByTestId("switch-network")).toBeNull())
		app.control.hangNext("claim")
		await app.user.click(screen.getByRole("button", { name: "Claim 1 note" }))
		await waitFor(() => expect(pickRow(A).getByText("Claiming")).toBeDefined())
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send the 2 notes left" }).disabled).toBe(true)
	})

	test("while a claim is out, an unconfirmed note's Send again waits, a retry sends nothing, and the claim's outcome lands", async () => {
		const answer: { gate: Promise<void> } = { gate: Promise.resolve() }
		let open = () => {}
		const { seen, patch } = counting()
		const app = await home(storeWith(B60, C40), (s) =>
			sessionWith((session) => {
				const port = session.batch as NonNullable<Session["batch"]>
				// The claim lands on chain at once; the wallet's answer waits for the gate.
				return {
					batch: { ...port, claim: (ids, on, from) => port.claim(ids, on, from).then((sent) => answer.gate.then(() => sent)) },
				}
			})(patch(s)),
		)
		await openMain(app, "200")
		app.control.failNext("send", "COPIED")
		await submit(app)
		act(() => app.control.advance(6))
		await waitFor(() => expect(buttonsOf(screen.getByTestId("batch-actions"))).toEqual(["Claim 1 note", "Send the 2 notes left"]))
		app.control.failNext("send", "LOST")
		await app.user.click(screen.getByRole("button", { name: "Send the 2 notes left" }))
		await waitFor(() => expect(pickRow(B).getByText("Unconfirmed")).toBeDefined())
		const proved = [...seen.proved]
		const sent = app.control.state().sent

		answer.gate = new Promise((r) => {
			open = r
		})
		const claim = screen.getByRole("button", { name: "Claim 1 note" })
		const again = pickRow(B).getByRole("button", { name: "Send again" })
		// Both clicks land before a render, so Send again still looks open: the guard cannot be the button alone.
		act(() => {
			claim.click()
			again.click()
		})
		await waitFor(() => expect(pickRow(A).getByText("Claiming")).toBeDefined())
		expect(pickRow(B).getByRole<HTMLButtonElement>("button", { name: "Send again" }).disabled).toBe(true)
		pickRow(B).getByText("Wait until the claim settles.")
		await act(() => new Promise((r) => setTimeout(r, 20)))
		expect(seen.proved).toEqual(proved)
		expect(app.control.state().sent.l1).toBe(sent.l1)

		open()
		await waitFor(() => expect(pickRow(A).getByText("Claimed")).toBeDefined())
		expect(app.control.state().sent).toEqual({ l1: sent.l1, aztec: 1 })
		expect(pickRow(B).getByRole<HTMLButtonElement>("button", { name: "Send again" }).disabled).toBe(false)
	})
})
