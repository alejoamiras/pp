// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { messageOf, pageMessageOf } from "../../data/errors"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { STAGE_COPY } from "../../data/pending"
import type { AztecPort } from "../../data/ports"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { connectAztec, FIXTURE_PAGE, labelRow, receiptsReading, renderApp, signIn } from "../../test-utils/app"
import { REPEAT_EXIT_LINE } from "./ExitDialogs"
import { EXIT_WINDOW_LINE, REPEAT_SEND_LINE } from "./shared"

afterEach(cleanup)

const WITHDRAW = "Withdraw to Ethereum"
const LABEL_WARNING = "A withdrawal from a label may still land"
const usdc = (n: number) => BigInt(Math.round(n * 1e6))
const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled
/** The visible reason a disabled button is tied to. */
const reasonOf = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? null

async function openWithdraw(app: ReturnType<typeof renderApp>) {
	await screen.findAllByTestId("label-row")
	await app.user.click(labelRow(LABELS.active).getByRole("button", { name: WITHDRAW }))
	return within(await screen.findByTestId("action-dialog"))
}

/** Types the payee over the signed-in account the field starts with. */
async function payTo(app: ReturnType<typeof renderApp>, dialog: ReturnType<typeof within>) {
	const payee = dialog.getByLabelText("Payee on Ethereum")
	await app.user.clear(payee)
	await app.user.type(payee, ACCOUNTS.sender)
}

async function review(app: ReturnType<typeof renderApp>, dialog: ReturnType<typeof within>, amount: string) {
	await app.user.type(dialog.getByLabelText(/Amount/), amount)
	await payTo(app, dialog)
	await app.user.click(await dialog.findByRole("button", { name: "Review" }))
	return within(await dialog.findByTestId("exit-review"))
}

describe("the label's withdrawal where the wallet seals it", () => {
	// Fails if a build whose wallet seals the withdrawal keeps the label's Withdraw closed, reviews it without its window,
	// the repeat warning or the wait for Ethereum's finality, keeps a seed past an edit of the form, or hands the port an
	// attempt that does not end when the hold the Confirm took is dropped.
	test("opens, reviews its window, its repeat and its finality, and sends under the hold the Confirm took", async () => {
		let holding = true
		const exitSeed = { forget: vi.fn(), attempt: vi.fn(() => () => holding) }
		let live: (() => boolean) | undefined
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, claimS1: true },
			patch: (s) => ({
				...s,
				exitSeed,
				aztec: {
					...s.aztec,
					exitPrivate: (from, a, on) => {
						live = on.live
						return s.aztec.exitPrivate(from, a, on)
					},
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		const dialog = await openWithdraw(app)
		const forgets = () => exitSeed.forget.mock.calls.length
		const mounted = forgets()
		await app.user.type(dialog.getByLabelText(/Amount/), "1")
		expect(forgets()).toBe(mounted + 1)
		await app.user.click(dialog.getByLabelText("Payee on Ethereum"))
		await app.user.paste(ACCOUNTS.sender)
		expect(forgets()).toBe(mounted + 2)
		await app.user.click(await dialog.findByRole("button", { name: "Review" }))
		const confirm = within(await dialog.findByTestId("exit-review"))
		expect([...confirm.getByTestId("exit-sealed-notes").children].map((p) => p.textContent)).toEqual([
			EXIT_WINDOW_LINE,
			REPEAT_EXIT_LINE,
			"Once it is on Aztec, collect its ticket on Ethereum from Exits after its epoch is proven and Ethereum has finalized that proof.",
		])
		// The send's repeat line is the send's: the withdrawal says its own.
		expect(dialog.queryByText(REPEAT_SEND_LINE)).toBeNull()
		await app.user.click(confirm.getByRole("button", { name: WITHDRAW }))
		await waitFor(() => expect(live?.()).toBe(true))
		expect(exitSeed.attempt).toHaveBeenCalledTimes(1)
		holding = false
		expect(live?.()).toBe(false)
	})
})

describe("the label's withdrawal to Ethereum", () => {
	test("the confirm shows the exact amount and what is public; the payee is on Exits once the wallet holds the send", async () => {
		const asked: string[] = []
		const calls: Parameters<AztecPort["exitPrivate"]>[1][] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					exitPrivate: async (_from, a, on) => {
						calls.push(a)
						on.handoff()
						return { status: "unconfirmed" as const }
					},
				},
				exits: {
					...s.exits,
					tickets: async (payee) => {
						asked.push(payee)
						return []
					},
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		const dialog = await openWithdraw(app)
		const confirm = await review(app, dialog, "1.005")
		confirm.getByText(ACCOUNTS.sender)
		confirm.getByText("1.005 USDC")
		expect(confirm.getByTestId("exit-public").textContent).toBe(
			"Public: the payee and the amount. This transaction does not name your Aztec account, but the amount and the timing can still link it to you.",
		)
		await app.user.click(confirm.getByRole("button", { name: WITHDRAW }))
		await dialog.findByText(messageOf("UNKNOWN"))
		expect(calls).toEqual([{ payee: ACCOUNTS.sender, amount: usdc(1.005), label: LABELS.active }])
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await waitFor(() => expect(asked).toContain(ACCOUNTS.sender))
	})

	test("once the wallet holds the request, the dialog shows what was sent, and a refetch that lowers the cap leaves it", async () => {
		// Only intervals are faked, and they still advance with real time, so the wallet, the dialog and waitFor run as usual.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		let low = false
		let lowReads = 0
		const app = renderApp({
			poll: 6_000,
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					// Elsewhere the label drops to 1, in its notes and its balance alike.
					notesByLabel: async (owner, label) => {
						if (!low || label !== LABELS.active) return s.aztec.notesByLabel(owner, label)
						lowReads++
						return [usdc(1)]
					},
					balancesByLabel: async (owner, range) => {
						const read = await s.aztec.balancesByLabel(owner, range)
						if (!low) return read
						return { ...read, rows: read.rows.map((r) => (r.label === LABELS.active ? { ...r, balance: usdc(1) } : r)) }
					},
					exitPrivate: (_from, _a, on) => {
						on.handoff()
						return new Promise(() => {})
					},
				},
			}),
		})
		await connectAztec(app.user)
		const dialog = await openWithdraw(app)
		const confirm = await review(app, dialog, "5")
		await app.user.click(confirm.getByRole("button", { name: WITHDRAW }))
		await dialog.findByText(STAGE_COPY.wallet.title)
		expect(dialog.queryByTestId("exit-review")).toBeNull()
		low = true
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		// The lowered notes were read, and the row behind the dialog shows the balance read beside them: that refetch has rendered.
		await waitFor(() => {
			expect(lowReads).toBeGreaterThan(0)
			labelRow(LABELS.active).getByText("1")
		})
		dialog.getByText("5 USDC")
		expect(dialog.queryByLabelText(/Amount/)).toBeNull()
	})

	test("the form takes at most the label's 8 largest notes, and an amount at that cap reaches the port", async () => {
		const nine = [5, 5, 5, 5, 5, 5, 5, 4, 1].map(usdc)
		const asked: bigint[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					notesByLabel: async (owner, label) => (label === LABELS.active ? nine : s.aztec.notesByLabel(owner, label)),
					exitPrivate: async (_from, a) => {
						asked.push(a.amount)
						return { status: "unconfirmed" as const }
					},
				},
			}),
		})
		await connectAztec(app.user)
		const dialog = await openWithdraw(app)
		await dialog.findByText(/^One transaction spends at most this label's 8 largest notes: up to 39 USDC\./)
		await app.user.type(dialog.getByLabelText(/Amount/), "40")
		await payTo(app, dialog)
		expect(disabled(dialog.getByRole("button", { name: "Enter a valid amount" }))).toBe(true)
		await app.user.clear(dialog.getByLabelText(/Amount/))
		await app.user.type(dialog.getByLabelText(/Amount/), "39")
		await app.user.click(dialog.getByRole("button", { name: "Review" }))
		await app.user.click(within(dialog.getByTestId("exit-review")).getByRole("button", { name: WITHDRAW }))
		await waitFor(() => expect(asked).toEqual([usdc(39)]))
	})

	test("nothing goes out when the connection is replaced while the send is being prepared", async () => {
		let hold = false
		const held: (() => void)[] = []
		// Holds the port call between the click and its handoff, where the stack port checks the list and the notes.
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					exitPrivate: (...a: Parameters<typeof s.aztec.exitPrivate>) =>
						hold ? new Promise((r) => held.push(() => r(s.aztec.exitPrivate(...a)))) : s.aztec.exitPrivate(...a),
				},
			}),
		})
		await connectAztec(app.user)
		const dialog = await openWithdraw(app)
		const confirm = await review(app, dialog, "5")
		hold = true
		await app.user.click(confirm.getByRole("button", { name: WITHDRAW }))
		act(() => app.control.disconnectAztec())
		await connectAztec(app.user)
		await act(async () => {
			for (const release of held.splice(0)) release()
		})
		expect(app.control.state().sent.aztec).toBe(0)
		expect(app.control.state().exits).toEqual([])
	})

	test("a revert says the fee was paid and holds the label's withdrawal, leaving Send and ragequit open", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		app.control.failNext("exitPrivate", "REVERTED")
		const dialog = await openWithdraw(app)
		const confirm = await review(app, dialog, "5")
		await app.user.click(confirm.getByRole("button", { name: WITHDRAW }))
		await dialog.findByText(pageMessageOf("WITHDRAW_REVERTED", FIXTURE_PAGE))
		// The failed dialog shows its review again, whose confirm goes through the send gate itself, not the row's reason.
		const sent = app.control.state().sent.aztec
		await app.user.click(within(dialog.getByTestId("exit-review")).getByRole("button", { name: WITHDRAW }))
		await dialog.findByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE))
		expect(app.control.state().sent.aztec).toBe(sent)
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		await waitFor(() =>
			expect(labelRow(LABELS.active).getAllByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE)).length).toBeGreaterThan(0),
		)
		const row = labelRow(LABELS.active)
		expect([WITHDRAW, "Send from this label"].map((name) => disabled(row.getByRole("button", { name })))).toEqual([true, false])
		expect(disabled(row.getByRole("button", { name: /Leave to Ethereum/ }))).toBe(false)
		expect(app.control.state().exits).toEqual([])
	})

	test("a withdrawal that reverts and is taken back to its form ends as sent once it is read included", async () => {
		let included = false
		const app = renderApp({
			poll: 50,
			patch: (s) => ({
				...s,
				clock: { ...s.clock, aztecFinalized: async () => Number.MAX_SAFE_INTEGER },
				receipts: receiptsReading(s, async () => (included ? { status: "success" } : { status: "pending" })),
			}),
		})
		await connectAztec(app.user)
		app.control.failNext("exitPrivate", "REVERTED")
		const dialog = await openWithdraw(app)
		const confirm = await review(app, dialog, "5")
		await app.user.click(confirm.getByRole("button", { name: WITHDRAW }))
		await dialog.findByText(pageMessageOf("WITHDRAW_REVERTED", FIXTURE_PAGE))
		await app.user.click(within(dialog.getByTestId("exit-review")).getByRole("button", { name: "Back" }))
		await waitFor(() => expect(dialog.queryByTestId("exit-review")).toBeNull())
		included = true
		await waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe("done"))
	})

	test.each([["exitPrivate", "WITHDRAW_REVERTED", LABEL_WARNING]] as const)(
		"after %s reverts, a ragequit stays open and warns on its form and its review that it may still land",
		async (action, reverted, warning) => {
			const app = renderApp()
			await connectAztec(app.user)
			await screen.findAllByTestId("label-row")
			app.control.failNext(action, "REVERTED")
			await app.user.click(labelRow(LABELS.active).getByRole("button", { name: WITHDRAW }))
			const dialog = within(await screen.findByTestId("action-dialog"))
			await app.user.click((await review(app, dialog, "5")).getByRole("button", { name: WITHDRAW }))
			await dialog.findByText(pageMessageOf(reverted, FIXTURE_PAGE))
			await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
			await waitFor(() => expect(screen.queryByTestId("action-dialog")).toBeNull())
			await app.user.click(labelRow(LABELS.active).getByRole("button", { name: /Leave to Ethereum/ }))
			const quit = within(await screen.findByTestId("action-dialog"))
			quit.getByText(warning)
			await app.user.click(await quit.findByLabelText(/^40 USDC/))
			await payTo(app, quit)
			await app.user.click(quit.getByRole("button", { name: "Review" }))
			quit.getByText(warning)
			expect(disabled(within(quit.getByTestId("exit-review")).getByRole("button", { name: /Leave to Ethereum/ }))).toBe(false)
		},
	)

	test("the button is closed with Send's reason on a label whose state closes its spends", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		expect(disabled(labelRow(LABELS.active).getByRole("button", { name: WITHDRAW }))).toBe(false)
		const revoked = labelRow(LABELS.revoked)
		const send = reasonOf(revoked.getByRole("button", { name: "Send from this label" }))
		expect(send).not.toBeNull()
		expect(reasonOf(revoked.getByRole("button", { name: WITHDRAW }))).toBe(send)
	})

	test("the button is closed where exit_private is not deployed, while Send stays open", async () => {
		const app = renderApp({ patch: (s) => ({ ...s, deployment: { ...s.deployment, stage: "2b" } }) })
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const active = labelRow(LABELS.active)
		expect(disabled(active.getByRole("button", { name: "Send from this label" }))).toBe(false)
		expect(reasonOf(active.getByRole("button", { name: WITHDRAW }))).toBe(messageOf("STAGE_UNSUPPORTED"))
	})
})
