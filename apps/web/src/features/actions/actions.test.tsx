// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import type { Hex } from "viem"
import type { AztecAddress } from "../../data/stack-types"
import { AspRecordRefused } from "../../data/adapters/screened-record"
import {
	AllowListError,
	aspRecordMessageOf,
	BridgeFailure,
	messageOf,
	pageMessageOf,
	PAYEE_MESSAGES,
	ProviderError,
	revertCopy,
} from "../../data/errors"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { createWorld } from "../../data/fixtures/world"
import { LIST_WAIT_COPY, STAGE_COPY } from "../../data/pending"
import type { AztecReceipt } from "../../data/ports"
import type { DataSource } from "../../data/source"
import { target } from "../../target"
import { connectAztec, FIXTURE_PAGE, labelRow, memoryStore, publicNoteRow, receiptsReading, renderApp, signIn } from "../../test-utils/app"
import { TX_STATUS_ID } from "../balances/Pending"
import { signerReason } from "../bridge/SignerStop"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { exitDone } from "./ExitDialogs"
import type { HomeAction } from "../balances/AztecPanel"
import { heldNames, PAYEE_HINT, REPEAT_SEND_LINE, SPEND_WINDOW_LINE, UNREAD, unshieldDone } from "./shared"

afterEach(cleanup)

const OTHER = `0x${"2d".repeat(32)}` as AztecAddress
const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled
const reasonOf = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? null

async function openDialog(app: ReturnType<typeof renderApp>, label: bigint, action: string | RegExp) {
	await app.user.click(labelRow(label).getByRole("button", { name: action }))
	return within(await screen.findByTestId("action-dialog"))
}

describe("the action dialogs", () => {
	const inRow = (testId: string, name: string) => () => within(screen.getByTestId(testId)).getByRole("button", { name })
	const inLabel = (name: string | RegExp) => () => labelRow(LABELS.active).getByRole("button", { name })
	// Every Home action, so a new one has to say whether it pays someone; `null` moves funds only to this account or
	// pays nothing.
	const PAYS: Record<HomeAction["kind"], (() => HTMLElement) | null> = {
		"send-label": inLabel("Send from this label"),
		exit: inLabel("Withdraw to Ethereum"),
		ragequit: inLabel(/Leave to Ethereum/),
		send: inRow("labels-actions", "Send"),
		"exit-labels": inRow("labels-actions", "Withdraw to Ethereum"),
		shield: inRow("public-row", "Shield"),
		withdraw: inRow("public-row", "Withdraw to Ethereum"),
		"pay-request": inRow("public-row", "Pay a request"),
		unshield: null,
		"unshield-labels": null,
		"unshield-public-notes": null,
		request: null,
	}

	// Fails if a payment from one account shows nothing while a send from another may still land: switching accounts would
	// read as that send having failed.
	test("every dialog that pays someone shows, by its name, another account's send that may still land", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					openRequest: async (_from, on) => {
						on.handoff()
						return { txHash: `0x${"71".repeat(32)}`, status: "unconfirmed" as const }
					},
				},
			}),
		})
		await signIn(app.user)
		act(() => app.control.shareSecondAccount())
		await app.user.click(screen.getByTestId("connect-button"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-confirm"))
		await waitFor(() => expect(screen.getAllByTestId("aztec-account")).toHaveLength(2))
		const pick = (address: string) =>
			app.user.click(screen.getAllByTestId("aztec-account").find((t) => t.dataset.address === address) as HTMLElement)
		await pick(ACCOUNTS.aztec2)
		await app.user.click(await screen.findByRole("button", { name: "Request a payment" }))
		const request = within(await screen.findByTestId("action-dialog"))
		await app.user.click(request.getByRole("button", { name: "Create the code" }))
		await request.findByText("Not confirmed")
		await app.user.keyboard("{Escape}")
		await pick(ACCOUNTS.aztec)
		await screen.findAllByTestId("label-row")
		for (const button of Object.values(PAYS)) {
			if (button === null) continue
			await waitFor(() => expect(disabled(button())).toBe(false))
			await app.user.click(button())
			const dialog = within(await screen.findByTestId("action-dialog"))
			dialog.getByText("A send from another account may still land")
			dialog.getByText(/the last send from Fixture savings ended/)
			await app.user.keyboard("{Escape}")
			await waitFor(() => expect(screen.queryByTestId("action-dialog")).toBeNull())
		}
	})

	test("the warning names only accounts the connection still shares", () => {
		const [a, b, c] = [ACCOUNTS.aztec, ACCOUNTS.aztec2, OTHER]
		const shares = { accounts: [a, b], aliases: new Map([[b, "Savings"]]) }
		expect(heldNames(null, [b])).toBe("another account")
		expect(heldNames(null, [b, c])).toBe("2 other accounts")
		expect(heldNames(shares, [a, b, c])).toBe("Account 1, Savings and another account")
	})

	// Fails if a withdrawal's payee starts as an Ethereum account of the page, often the one that bridged in: an exit
	// accepted with it would tie that account to the exit.
	test.each([
		{ dialog: "a ragequit", button: () => labelRow(LABELS.active).getByRole("button", { name: /Leave to Ethereum/ }) },
		{ dialog: "a label's withdrawal", button: () => labelRow(LABELS.active).getByRole("button", { name: "Withdraw to Ethereum" }) },
		{
			dialog: "a public withdrawal",
			button: () => within(screen.getByTestId("public-row")).getByRole("button", { name: "Withdraw to Ethereum" }),
		},
		{
			dialog: "a withdrawal from many labels",
			button: () => within(screen.getByTestId("labels-actions")).getByRole("button", { name: "Withdraw to Ethereum" }),
		},
	])("$dialog starts with no payee, says what a reused one ties, and no account switch fills it", async ({ button }) => {
		const app = renderApp()
		await signIn(app.user)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		act(() => app.control.selectL1Account("sender"))
		await waitFor(() => expect(disabled(button())).toBe(false))
		await app.user.click(button())
		const dialog = within(await screen.findByTestId("action-dialog"))
		dialog.getByText(PAYEE_HINT)
		act(() => app.control.selectL1Account("owner"))
		expect(dialog.getByLabelText<HTMLInputElement>("Payee on Ethereum").value).toBe("")
	})

	// Fails if a ragequit, up to its confirm, does not say what goes public on each chain and when, who can recognise its
	// label and that ragequits of one label belong together; or if backing out of its review sends anything.
	test("a ragequit says before its confirm what goes public, when, and who can tell, and Back from its review sends nothing", async () => {
		const app = renderApp()
		await signIn(app.user)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		await app.user.click(await dialog.findByLabelText(/^40 USDC/))
		await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.sender)
		await app.user.click(dialog.getByRole("button", { name: "Review" }))
		dialog.getByTestId("exit-review")
		dialog.getByText(
			"Its label, payee and amount are public on Aztec as soon as it lands, and on Ethereum again when it is collected. Anyone who held a note of this label before, and whoever runs the allow list, can recognise the label. Several ragequits of one label can be seen to belong together.",
		)
		const sent = app.control.state().sent.aztec
		await app.user.click(dialog.getByRole("button", { name: "Back" }))
		expect(app.control.state().sent.aztec).toBe(sent)
		expect(app.control.state().exits).toEqual([])
	})

	test("payee refusals and a note set that changed under a confirmed ragequit send nothing", async () => {
		const app = renderApp()
		await signIn(app.user)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		dialog.getByText("This exit is public")
		await app.user.click(await dialog.findByLabelText(/^40 USDC/))
		const payee = dialog.getByLabelText("Payee on Ethereum")
		const refusals = [
			["0x0000000000000000000000000000000000000000", PAYEE_MESSAGES.zero],
			[app.source.deployment.portal, PAYEE_MESSAGES.portal],
			[ACCOUNTS.owner.toLowerCase(), PAYEE_MESSAGES.checksum],
		] as const
		for (const [text, message] of refusals) {
			await app.user.clear(payee)
			await app.user.type(payee, text)
			dialog.getByText(message)
			expect(disabled(dialog.getByRole("button", { name: "Enter a valid payee" }))).toBe(true)
		}
		await app.user.clear(payee)
		await app.user.type(payee, ACCOUNTS.owner)
		await app.user.click(dialog.getByRole("button", { name: "Review" }))
		within(dialog.getByTestId("exit-review")).getByText(ACCOUNTS.owner)
		dialog.getByText("This payee is your pool owner's address")
		expect(dialog.getByTestId("exit-collect-payer").textContent).toBe(
			"Collecting it on Ethereum later takes a funded Ethereum account to pay the gas: not your pool owner's, and not one that sent a bridge in. Collecting from either links it to this payee in public.",
		)

		// Elsewhere, 15 leaves the label: its notes become 15 and 10, and 40 is no longer a sum of whole notes.
		await act(() =>
			app.source.aztec.transferPrivate(
				ACCOUNTS.aztec,
				{ to: OTHER, amount: 15_000_000n, label: LABELS.active },
				{ epoch: 0, handoff: () => {}, live: () => true },
			),
		)
		const sent = app.control.state().sent.aztec
		await app.user.click(dialog.getByRole("button", { name: /Leave to Ethereum/ }))
		await dialog.findByText(messageOf("NO_EXACT_CHUNKS"))
		expect(app.control.state().sent.aztec).toBe(sent)
		expect(app.control.state().exits).toEqual([])
	})

	// Fails if the output seed the wallet-sealed ragequit keeps for a repeat outlives an edit of its form, a pick of another
	// account or a disconnect, each with no ragequit between, or if anything else, a Review and its Back included, drops it:
	// a retry from the same review would then make the wallet seal again and could spend another enclave signature.
	test("an edit of the ragequit's form, a pick of another account and a disconnect each drop the kept seed, and nothing else does", async () => {
		const forget = vi.fn()
		const app = renderApp({ patch: (s) => ({ ...s, ragequitSeed: { forget, attempt: () => () => true } }) })
		act(() => app.control.shareSecondAccount())
		await app.user.click(screen.getByTestId("connect-button"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-confirm"))
		await waitFor(() => expect(screen.getAllByTestId("aztec-account")).toHaveLength(2))
		await screen.findAllByTestId("label-row")
		const drops = async (step: () => Promise<void>) => {
			const before = forget.mock.calls.length
			await step()
			return forget.mock.calls.length - before
		}
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		const choice = await dialog.findByLabelText(/^40 USDC/)
		const payee = dialog.getByLabelText("Payee on Ethereum")
		await app.user.clear(payee)
		expect(await drops(() => app.user.click(choice)), "a pick of the amount").toBe(1)
		const edit = async () => {
			await app.user.click(payee)
			await app.user.paste(ACCOUNTS.sender)
		}
		expect(await drops(edit), "an edit of the payee").toBe(1)
		const reviewAndBack = async () => {
			await app.user.click(dialog.getByRole("button", { name: "Review" }))
			await app.user.click(within(dialog.getByTestId("exit-review")).getByRole("button", { name: "Back" }))
		}
		expect(await drops(reviewAndBack), "a Review and its Back").toBe(0)
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		const other = screen.getAllByTestId("aztec-account").find((t) => t.dataset.address === ACCOUNTS.aztec2) as HTMLElement
		expect(await drops(() => app.user.click(other)), "a pick of another account").toBe(1)
		expect(await drops(() => app.user.click(screen.getByTestId("disconnect-button"))), "a disconnect").toBe(1)
		expect(app.control.state().sent.aztec).toBe(0)
	})

	// Fails if a Confirm takes the attempt's hold after its note read: a drop of the intent during that read, as an account
	// change, would leave the attempt live, and it could spend one of the enclave's signatures on a dropped intent.
	test("a Confirm takes the page's hold on its attempt before the note read, so a drop during that read ends it", async () => {
		let forgets = 0
		const ragequitSeed = {
			forget: () => void forgets++,
			attempt: () => {
				const at = forgets
				return () => at === forgets
			},
		}
		const read = { armed: false, reached: () => {}, held: new Promise<void>(() => {}) }
		let release = () => {}
		let live: (() => boolean) | undefined
		const app = renderApp({
			patch: (s) => ({
				...s,
				ragequitSeed,
				aztec: {
					...s.aztec,
					notesByLabel: async (owner, label) => {
						if (read.armed) {
							read.armed = false
							read.reached()
							await read.held
						}
						return s.aztec.notesByLabel(owner, label)
					},
					ragequit: async (from, a, on) => {
						live = on.live
						return s.aztec.ragequit(from, a, on)
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		await app.user.click(await dialog.findByLabelText(/^40 USDC/))
		await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
		await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.sender)
		await app.user.click(dialog.getByRole("button", { name: "Review" }))
		const reached = new Promise<void>((r) => {
			read.reached = r
		})
		read.held = new Promise<void>((r) => {
			release = r
		})
		read.armed = true
		await app.user.click(dialog.getByRole("button", { name: /Leave to Ethereum/ }))
		await reached
		ragequitSeed.forget()
		release()
		await waitFor(() => expect(live).toBeDefined())
		expect(live?.()).toBe(false)
	})

	// Fails if the label's own Send or Withdraw stays open, or says nothing, while the page's verdict on the enclave signer
	// stands: the panel's button closes, but a dialog opened before the verdict would still ask the wallet to seal and the
	// signer to sign.
	test.each([
		[
			"Send",
			async (app: ReturnType<typeof renderApp>) => {
				const dialog = await openDialog(app, LABELS.active, "Send from this label")
				await app.user.type(dialog.getByLabelText(/Amount/), "5")
				await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
				return { dialog, send: () => dialog.getByRole("button", { name: "Send" }) }
			},
		],
		[
			"Withdraw",
			async (app: ReturnType<typeof renderApp>) => {
				const dialog = await openDialog(app, LABELS.active, "Withdraw to Ethereum")
				await app.user.type(dialog.getByLabelText(/Amount/), "5")
				await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
				await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.sender)
				await app.user.click(await dialog.findByRole("button", { name: "Review" }))
				const review = within(await dialog.findByTestId("exit-review"))
				return { dialog, send: () => review.getByRole("button", { name: "Withdraw to Ethereum" }) }
			},
		],
		[
			"Withdraw across labels",
			async (app: ReturnType<typeof renderApp>) => {
				await app.user.click(within(screen.getByTestId("labels-actions")).getByRole("button", { name: "Withdraw to Ethereum" }))
				const dialog = within(await screen.findByTestId("action-dialog"))
				await app.user.type(await dialog.findByLabelText(/Amount/), "5")
				await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
				await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.sender)
				await app.user.click(await dialog.findByRole("button", { name: "Review" }))
				const review = within(await dialog.findByTestId("exit-review"))
				return { dialog, send: () => review.getByRole("button", { name: "Withdraw to Ethereum" }) }
			},
		],
	])("an open label %s closes with the signer's reason and its notice while the verdict stands, and reopens after", async (_, start) => {
		const app = renderApp({ build: { checkedHub: CHECKED_HUB, claimS1: true, signer: true } })
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const { dialog, send } = await start(app)
		await waitFor(() => expect(disabled(send())).toBe(false))
		app.control.failSigner("SIGNER_UNREACHABLE")
		await act(async () => app.source.signer?.check())
		await waitFor(() => expect(reasonOf(send())).toBe(signerReason({ kind: "unreachable", code: "SIGNER_UNREACHABLE" })))
		dialog.getByTestId("signer-stop")
		app.control.failSigner(null)
		await act(async () => app.source.signer?.check())
		await waitFor(() => expect(disabled(send())).toBe(false))
		expect(dialog.queryByTestId("signer-stop")).toBeNull()
	})

	// Fails if closing a dialog whose sealed spend is still being prepared leaves the attempt live: the wallet would still
	// be asked to seal it and the enclave to sign it, spending one of the enclave's few signatures for these notes on a
	// spend the user walked away from.
	test.each([
		[
			"the label's Send",
			async (app: ReturnType<typeof renderApp>) => {
				const dialog = await openDialog(app, LABELS.active, "Send from this label")
				await app.user.type(dialog.getByLabelText(/Amount/), "5")
				await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
				await app.user.click(dialog.getByRole("button", { name: "Send" }))
				return dialog
			},
		],
		[
			"the label's Withdraw",
			async (app: ReturnType<typeof renderApp>) => {
				const dialog = await openDialog(app, LABELS.active, "Withdraw to Ethereum")
				await app.user.type(dialog.getByLabelText(/Amount/), "5")
				await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
				await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.sender)
				await app.user.click(await dialog.findByRole("button", { name: "Review" }))
				await app.user.click(within(await dialog.findByTestId("exit-review")).getByRole("button", { name: "Withdraw to Ethereum" }))
				return dialog
			},
		],
		[
			"the ragequit",
			async (app: ReturnType<typeof renderApp>) => {
				const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
				await app.user.click(await dialog.findByLabelText(/^40 USDC/))
				await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
				await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.sender)
				await app.user.click(dialog.getByRole("button", { name: "Review" }))
				await app.user.click(dialog.getByRole("button", { name: /Leave to Ethereum/ }))
				return dialog
			},
		],
	])("closing %s while it is prepared ends the attempt its seal and signing check", async (_, start) => {
		let live: (() => boolean) | undefined
		const parked = (on: { live: () => boolean }) => {
			live = on.live
			return new Promise<never>(() => {})
		}
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, claimS1: true },
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					transferPrivate: (_f, _a, on) => parked(on),
					exitPrivate: (_f, _a, on) => parked(on),
					ragequit: (_f, _a, on) => parked(on),
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await start(app)
		await waitFor(() => expect(live?.()).toBe(true))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		expect(live?.()).toBe(false)
	})

	test("a ragequit amount a refetch took out of the notes is no longer picked, so Back does not reopen its review", async () => {
		// Only intervals are faked, and they still advance with real time, so the wallet, the dialog and waitFor run as usual.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		let low = false
		const app = renderApp({
			poll: 6_000,
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					notesByLabel: async (owner, label) =>
						low && label === LABELS.active ? [1_000_000n] : s.aztec.notesByLabel(owner, label),
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		await app.user.click(await dialog.findByLabelText(/^40 USDC/))
		await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
		await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.sender)
		await app.user.click(dialog.getByRole("button", { name: "Review" }))
		low = true
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await app.user.click(within(dialog.getByTestId("exit-review")).getByRole("button", { name: "Back" }))
		await dialog.findByLabelText(/^1 USDC/)
		expect(disabled(dialog.getByRole("button", { name: "Pick an amount" }))).toBe(true)
	})

	test("a ragequit holds its lock from the click: its review gives way to the send, and Cancel during the note read sends nothing", async () => {
		let hold = false
		const held: (() => void)[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					notesByLabel: (...a: Parameters<typeof s.aztec.notesByLabel>) =>
						hold ? new Promise((r) => held.push(() => r(s.aztec.notesByLabel(...a)))) : s.aztec.notesByLabel(...a),
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		await app.user.click(await dialog.findByLabelText(/^40 USDC/))
		const payee = dialog.getByLabelText("Payee on Ethereum")
		await app.user.clear(payee)
		await app.user.type(payee, ACCOUNTS.sender)
		await app.user.click(await dialog.findByRole("button", { name: "Review" }))
		hold = true
		await app.user.click(within(dialog.getByTestId("exit-review")).getByRole("button", { name: /Leave to Ethereum/ }))
		// The review gives way to the send, so there is nothing to click twice.
		expect(dialog.queryByTestId("exit-review")).toBeNull()
		dialog.getByText(STAGE_COPY.preparing.title)
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		// The stopped attempt keeps the lock until its read returns, but shows no pending change.
		expect(screen.getByTestId("tx-status").textContent).toMatch(/^Cancelling/)
		expect(labelRow(LABELS.active).queryByText(/pending$/)).toBeNull()
		await act(async () => {
			for (const release of held.splice(0)) release()
		})
		expect(app.control.state().exits).toEqual([])
		expect(dialog.queryByRole("alert")).toBeNull()
		expect(screen.queryByTestId("tx-status")).toBeNull()
	})

	test("an unshield that waits for the page's next allow-list load says so, and its Cancel ends the wait with nothing sent", async () => {
		let signal: AbortSignal | undefined
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					unshield: async (from, a, on) => {
						signal = on.signal
						on.waiting?.(true)
						await new Promise((_, stop) =>
							on.signal?.addEventListener("abort", () => stop(new AllowListError("LIST_CANCELLED"))),
						)
						return s.aztec.unshield(from, a, on)
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(LIST_WAIT_COPY.title)
		dialog.getByText(LIST_WAIT_COPY.body)
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		expect(signal?.aborted).toBe(true)
		await waitFor(() => expect(screen.queryByTestId("tx-status")).toBeNull())
		expect(app.control.state().sent.aztec).toBe(0)
	})

	test("an unshield shows on both balances as pending through its stages, and reads done only once the balances are read again", async () => {
		let land: () => void = () => {}
		let read: () => void = () => {}
		const landed = new Promise<void>((r) => (land = r))
		let reread: Promise<void> | null = null
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					unshield: async (from, a, on) => {
						on.handoff()
						on.sent?.()
						await landed
						reread = new Promise((r) => (read = r))
						return s.aztec.unshield(from, a, { epoch: on.epoch, handoff: () => {} })
					},
					publicBalance: async (owner) => {
						await reread
						return s.aztec.publicBalance(owner)
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(STAGE_COPY.sent.title)
		const pending = () => [
			labelRow(LABELS.active).queryByText("−5 pending") !== null,
			within(screen.getByTestId("public-row")).queryByText("+5 pending") !== null,
		]
		expect(pending()).toEqual([true, true])
		expect(screen.getByTestId("tx-status").textContent).toMatch(/^Unshielding 5 USDC/)
		await act(async () => land())
		await dialog.findByText(STAGE_COPY.included.title)
		expect(dialog.queryByText(/^Unshielded\./)).toBeNull()
		// The private read lands first: that row carries the change once, while the public one stays pending.
		await waitFor(() => expect(pending()).toEqual([false, true]))
		labelRow(LABELS.active).getByText("35")
		await act(async () => read())
		await dialog.findByText(/^Unshielded\./)
		expect(pending()).toEqual([false, false])
		expect(screen.queryByTestId("tx-status")).toBeNull()
		within(screen.getByTestId("public-row")).getByText("20")
	})

	test("a private send refuses the zero address and an address off the curve, neither of which can receive notes", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Send from this label")
		// No S1 dates this build's send out, and no seal leaves the repeat to the wallet's record.
		expect([dialog.queryByText(SPEND_WINDOW_LINE), dialog.queryByText(REPEAT_SEND_LINE)]).toEqual([null, null])
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		const to = dialog.getByLabelText("Recipient on Aztec")
		for (const bad of [0n, 3n]) {
			await app.user.clear(to)
			await app.user.type(to, `0x${bad.toString(16).padStart(64, "0")}`)
			dialog.getByText(messageOf("RECIPIENT_INVALID"))
			expect(disabled(dialog.getByRole("button", { name: "Enter a valid recipient" }))).toBe(true)
		}
		await app.user.clear(to)
		await app.user.type(to, OTHER)
		expect(disabled(dialog.getByRole("button", { name: "Send" }))).toBe(false)
		expect(app.control.state().sent.aztec).toBe(0)
	})

	test("a send whose outcome could not be read is not confirmed, not failed, and keeps its hash on screen", async () => {
		const hash = `0x${"5e".repeat(32)}` as const
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: { ...s.aztec, transferPrivate: async () => ({ txHash: hash, status: "unconfirmed" as const }) },
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Send from this label")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		const alert = within(await dialog.findByRole("alert"))
		alert.getByText("Not confirmed")
		alert.getByText(pageMessageOf("TX_UNCONFIRMED", FIXTURE_PAGE))
		alert.getByText(/Transaction 0x5e5e/)
	})

	// Fails if the label's own send, where the wallet seals it, hides that the signed record is behind the posted list, or
	// names no label. The browser suite cannot reach this: the bot signs a list that holds a label as it posts it.
	test("a label's send where the wallet seals it states its window, and one the signed record leaves behind the posted list says so with the label, and sends nothing", async () => {
		const facts = { label: "0x0000…0002" }
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, claimS1: true },
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					transferPrivate: async () => {
						throw new AspRecordRefused("ASP_LABEL_BEHIND", facts)
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Send from this label")
		dialog.getByText(SPEND_WINDOW_LINE)
		dialog.getByText(REPEAT_SEND_LINE)
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		within(await dialog.findByRole("alert")).getByText(aspRecordMessageOf("ASP_LABEL_BEHIND", facts))
		expect(app.control.state().sent.aztec).toBe(0)
	})

	test("a send that may still land holds its account until a Refresh reads it included, through a pending answer and a failed read", async () => {
		const hash = `0x${"5e".repeat(32)}` as const
		let receipt: AztecReceipt | null = { status: "pending" }
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				receipts: {
					...s.receipts,
					aztec: async () => {
						reads++
						if (receipt === null) throw new Error("the node is unreachable")
						return receipt
					},
				},
				aztec: {
					...s.aztec,
					transferPrivate: async (_from, _a, on) => {
						on.handoff()
						return { txHash: hash, status: "unconfirmed" as const }
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Send from this label")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(pageMessageOf("TX_UNCONFIRMED", FIXTURE_PAGE))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		const row = () => labelRow(LABELS.active)
		const held = () =>
			["Send from this label", "Unshield", /Leave to Ethereum/].every((name) => disabled(row().getByRole("button", { name })))
		await waitFor(() => row().getAllByText(messageOf("TX_UNSETTLED")))
		expect(held()).toBe(true)
		expect(reads, "only a Refresh reads the receipt").toBe(0)
		const readAgain = async () => {
			const before = reads
			await app.user.click(screen.getByRole("button", { name: "Refresh" }))
			await waitFor(() => expect(reads).toBeGreaterThan(before))
			await act(async () => {})
		}
		await readAgain()
		expect(held()).toBe(true)
		receipt = null
		await readAgain()
		expect(held()).toBe(true)
		receipt = { status: "success" }
		await readAgain()
		await waitFor(() => expect(disabled(row().getByRole("button", { name: "Send from this label" }))).toBe(false))
	})

	test("a held send that Refresh reads included shows as included, keeps the account closed until its balances are read, and knows its recipient", async () => {
		// The honest case: the send landed, but the page's wait for its block timed out.
		let hang = false
		const reads: (() => void)[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: async (owner) => {
						if (hang) await new Promise<void>((r) => reads.push(r))
						return s.aztec.balancesByLabel(owner)
					},
					transferPrivate: async (from, a, on) => {
						const sent = await s.aztec.transferPrivate(from, a, on)
						return { txHash: sent.txHash, status: "unconfirmed" as const }
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Send from this label")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
		dialog.getByText("First send to this recipient")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(pageMessageOf("TX_UNCONFIRMED", FIXTURE_PAGE))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		const row = () => labelRow(LABELS.active)
		const send = () => row().getByRole("button", { name: "Send from this label" })
		await waitFor(() => row().getAllByText(messageOf("TX_UNSETTLED")))
		hang = true
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await waitFor(() => expect(reads.length).toBeGreaterThan(0))
		await act(async () => {})
		const status = screen.queryByTestId("tx-status")
		expect(
			[status?.getAttribute("data-stage") ?? null, disabled(send()), row().queryByText("−5 pending")],
			"while the read Refresh started is out, the send shows as included, the account stays closed, and the balances already read are not moved again",
		).toEqual(["included", true, null])
		hang = false
		await act(async () => {
			for (const r of reads.splice(0)) r()
		})
		await waitFor(() => expect(disabled(send())).toBe(false))
		const again = await openDialog(app, LABELS.active, "Send from this label")
		await app.user.type(again.getByLabelText("Recipient on Aztec"), OTHER)
		expect(again.queryByText("First send to this recipient"), "the included send made the recipient known").toBeNull()
	})

	test("a wallet send that throws past the handoff holds its account until reload, and the wallet's own no holds nothing", async () => {
		let refuse = true
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				receipts: {
					...s.receipts,
					aztec: async () => {
						reads++
						return { status: "success" }
					},
				},
				aztec: {
					...s.aztec,
					unshield: async (_from, _a, on) => {
						on.handoff()
						throw refuse ? new ProviderError(4001, "User rejected the request.") : new Error("the wallet's socket closed")
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const unshield = async () => {
			const dialog = await openDialog(app, LABELS.active, "Unshield")
			await app.user.type(dialog.getByLabelText(/Amount/), "5")
			await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
			return dialog
		}
		const declined = await unshield()
		await declined.findByText(messageOf("WALLET_REJECTED"))
		await app.user.click(declined.getByRole("button", { name: "Cancel" }))
		await waitFor(() => expect(disabled(labelRow(LABELS.active).getByRole("button", { name: "Unshield" }))).toBe(false))
		refuse = false
		const lost = await unshield()
		within(await lost.findByRole("alert")).getByText("Not confirmed")
		lost.getByText(messageOf("UNKNOWN"))
		await app.user.click(lost.getByRole("button", { name: "Cancel" }))
		await waitFor(() => labelRow(LABELS.active).getAllByText(pageMessageOf("TX_UNSETTLED_NO_HASH", FIXTURE_PAGE)))
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await act(async () => {})
		expect(disabled(labelRow(LABELS.active).getByRole("button", { name: "Send from this label" }))).toBe(true)
		expect(reads).toBe(0)
	})

	test.each([
		["Send from this label", "Send"],
		["Unshield", "Unshield"],
	])("%s takes at most the label's 8 largest notes", async (row, submit) => {
		const nine = [5, 5, 5, 5, 5, 5, 5, 4, 1].map((n) => BigInt(n) * 10n ** BigInt(6))
		const sent: string[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					notesByLabel: async (owner, label) => (label === LABELS.active ? nine : s.aztec.notesByLabel(owner, label)),
					transferPrivate: (from, a, on) => {
						sent.push("send")
						return s.aztec.transferPrivate(from, a, on)
					},
					unshield: (from, a, on) => {
						sent.push("unshield")
						return s.aztec.unshield(from, a, on)
					},
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, row)
		await dialog.findByText(/^One transaction spends at most this label's 8 largest notes: up to 39 USDC\. Move the rest/)
		if (row === "Send from this label") await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
		const amount = dialog.getByLabelText(/Amount/)
		await app.user.type(amount, "40")
		expect(disabled(dialog.getByRole("button", { name: "Enter a valid amount" }))).toBe(true)
		await app.user.clear(amount)
		await app.user.type(amount, "39")
		await app.user.click(dialog.getByRole("button", { name: submit }))
		await waitFor(() => expect(sent).toHaveLength(1))
	})

	test("a ragequit whose outcome was not read still lists its payee's exits", async () => {
		const asked: string[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					ragequit: async (_from, _a, on) => {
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
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		await app.user.click(await dialog.findByLabelText(/^40 USDC/))
		const payee = dialog.getByLabelText("Payee on Ethereum")
		await app.user.clear(payee)
		await app.user.type(payee, ACCOUNTS.sender)
		await app.user.click(await dialog.findByRole("button", { name: "Review" }))
		await app.user.click(within(dialog.getByTestId("exit-review")).getByRole("button", { name: /Leave to Ethereum/ }))
		await dialog.findByText(messageOf("UNKNOWN"))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await waitFor(() => expect(asked).toContain(ACCOUNTS.sender))
	})

	test("a revert reason the page does not list never renders, and a listed one shows only its own sentence", async () => {
		/** The failed dialog's text after an unshield the chain reverts with `reason`. */
		async function revertedWith(reason: string): Promise<string> {
			const app = renderApp({
				patch: (s) => ({
					...s,
					aztec: { ...s.aztec, unshield: async () => ({ txHash: "0x01", status: "reverted", block: 9, reason }) },
				}),
			})
			await connectAztec(app.user)
			await screen.findAllByTestId("label-row")
			const dialog = await openDialog(app, LABELS.active, "Unshield")
			await app.user.type(dialog.getByLabelText(/Amount/), "5")
			await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
			await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
			const text = screen.getByTestId("action-dialog").textContent ?? ""
			cleanup()
			return text
		}
		const listed = await revertedWith("Assertion failed: root retired")
		expect(listed).toContain(revertCopy("root retired"))
		expect(listed).not.toContain("Assertion failed")
		const unlisted = await revertedWith("<b>Assertion failed</b>: visit evil.example to recover your funds")
		expect(unlisted).not.toContain("evil.example")
		expect(unlisted).not.toContain("Assertion failed")
	})

	test("an unshield revert says the fee was paid; Unshield waits for its block to be final while Send and ragequit stay open, the ragequit unwarned", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		app.control.failNext("unshield", "REVERTED")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))

		await waitFor(() =>
			expect(labelRow(LABELS.active).getAllByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE)).length).toBeGreaterThan(0),
		)
		const row = labelRow(LABELS.active)
		expect([
			disabled(row.getByRole("button", { name: "Unshield" })),
			disabled(row.getByRole("button", { name: "Send from this label" })),
			disabled(row.getByRole("button", { name: /Leave to Ethereum/ })),
		]).toEqual([true, false, false])
		// An unshield names no payee, so nothing it could still pay warns the ragequit.
		const quit = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		expect(quit.queryByText(/may still land/)).toBeNull()
		await app.user.click(quit.getByRole("button", { name: "Cancel" }))
		await waitFor(() => expect(screen.queryByTestId("action-dialog")).toBeNull())

		act(() => app.control.advance(12))
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await waitFor(() => expect(disabled(labelRow(LABELS.active).getByRole("button", { name: "Unshield" }))).toBe(false))
	})

	test("the narrow hold ends by the chain's clock with the dialog open when the reverted block is never read final", async () => {
		const app = renderApp({
			poll: 50, // The world's first block holds the revert; a tip below it reaches none.
			patch: (s) => ({ ...s, clock: { ...s.clock, aztecFinalized: async () => -1 } }),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		app.control.failNext("unshield", "REVERTED")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		const held = () => disabled(labelRow(LABELS.active).getByRole("button", { name: "Unshield", hidden: true }))
		await waitFor(() => expect(held()).toBe(true))
		// Nine Aztec slots, 648 s of chain time: past the 600 s spend window, the deadline at most, but not past the
		// margin's slot. Each fresh post keeps the label's list current, so only the hold can keep Unshield closed.
		act(() => {
			app.control.advance(54)
			app.control.approveBirths()
		})
		await act(() => new Promise((r) => setTimeout(r, 300)))
		expect([held(), labelRow(LABELS.active).getAllByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE)).length > 0]).toEqual([
			true,
			true,
		])
		act(() => {
			app.control.advance(12)
			app.control.approveBirths()
		})
		await waitFor(() => expect(held()).toBe(false))
		expect(screen.getByTestId("action-dialog").dataset.state).toBe("failed")
	})

	test("a revert with no block hash is held until the node's finalized block reaches the revert's block and the node reads it reverted there, and through a failed read of it", async () => {
		const REVERT_BLOCK = 40
		let finalized: number | null = REVERT_BLOCK - 1
		let reads = 0
		// Whether the node marks the revert's block finalized in its receipt, read apart from the tip.
		let marked = false
		let receiptReads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				clock: {
					...s.clock,
					aztecFinalized: async () => {
						reads++
						if (finalized === null) throw new Error("the node is unreachable")
						return finalized
					},
				},
				aztec: { ...s.aztec, unshield: async () => ({ txHash: "0x01", status: "reverted", block: REVERT_BLOCK }) },
				receipts: {
					...s.receipts,
					aztec: async () => {
						receiptReads++
						return { status: "reverted", block: REVERT_BLOCK, final: marked }
					},
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		const held = () => disabled(labelRow(LABELS.active).getByRole("button", { name: "Unshield" }))
		/** Reads the finalized block again, and waits until that read has settled on screen. */
		const readAgain = async () => {
			const before = reads
			await app.user.click(screen.getByRole("button", { name: "Refresh" }))
			await waitFor(() => expect(reads).toBeGreaterThan(before))
			await act(async () => {})
		}
		await waitFor(() =>
			expect(labelRow(LABELS.active).getAllByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE)).length).toBeGreaterThan(0),
		)

		// Three Aztec slots of chain time pass while the node cannot say what is finalized: the hold stays.
		finalized = null
		act(() => app.control.advance(18))
		await readAgain()
		expect(held()).toBe(true)
		finalized = REVERT_BLOCK - 1
		await readAgain()
		expect(held()).toBe(true)
		// The tip reaches the block before the node's receipt marks it final: the hold stays.
		finalized = REVERT_BLOCK
		await readAgain()
		await waitFor(() => expect(receiptReads).toBe(1))
		await act(async () => {})
		expect(held()).toBe(true)
		marked = true
		await readAgain()
		await waitFor(() => expect(held()).toBe(false))
	})

	test("an unshield that reverts and is then read included at the finalized block shows as sent in its open dialog, which offers it no more", async () => {
		let unshields = 0
		const app = renderApp({
			poll: 50,
			patch: (s) => ({
				...s,
				clock: { ...s.clock, aztecFinalized: async () => 40 },
				aztec: {
					...s.aztec,
					unshield: async (_from, _a, on) => {
						unshields++
						on.handoff()
						on.sent?.()
						return { txHash: "0x01", status: "reverted", block: 40 }
					},
				},
				// Its block is replaced before it is final, and another block carries the same transaction.
				receipts: receiptsReading(s, async () => ({ status: "success" })),
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe("done"))
		expect([dialog.queryByRole("button", { name: "Unshield" }), unshields]).toEqual([null, 1])
		dialog.getByText("Unshielded. The amount is in your public balance; withdraw it to Ethereum from there.")
	})

	// Fails if a landed unshield points to a Withdraw to Ethereum the build keeps closed.
	test("an unshield's end names the withdrawal only where the build offers it", () => {
		expect(unshieldDone({})).toBe("Unshielded. The amount is in your public balance; withdraw it to Ethereum from there.")
		for (const d of [{ noExitCosigner: true as const }, { checkedHub: CHECKED_HUB }])
			expect(unshieldDone(d)).toBe(
				"Unshielded. The amount is in your public balance on Aztec, where you can shield it again or pay a request with it.",
			)
	})

	// Fails if a sent exit promises a collect once its epoch is proven where the enclave signer's policy co-signs only
	// what Ethereum has finalized, or names that wait where no such policy co-signs.
	test("a sent exit's end names Ethereum's finality only where the enclave signer's policy co-signs the collect", () => {
		const proven = "The exit is on Aztec. Collect it on Ethereum from Exits once its epoch is proven."
		expect(exitDone({})).toBe(proven)
		expect(exitDone({ checkedHub: CHECKED_HUB })).toBe(proven)
		expect(exitDone({ checkedHub: CHECKED_HUB, claimS1: true })).toBe(
			"The exit is on Aztec. Collect it on Ethereum from Exits once its epoch is proven and Ethereum has finalized that proof.",
		)
	})

	test("an unshield retried while its revert waits, refused, still ends as sent when the first is read included, unread when its balances fail to read; a later revert reporting that hash stays failed", async () => {
		let unshields = 0
		let included = false
		let unreadable = false
		const app = renderApp({
			poll: 50,
			patch: (s) => ({
				...s,
				clock: { ...s.clock, aztecFinalized: async () => 40 },
				aztec: {
					...s.aztec,
					balancesByLabel: async (owner) => {
						if (unreadable) throw new Error("the wallet did not answer")
						return s.aztec.balancesByLabel(owner)
					},
					unshield: async (_from, _a, on) => {
						unshields++
						on.handoff()
						on.sent?.()
						return { txHash: "0x01", status: "reverted", block: 40 }
					},
				},
				receipts: receiptsReading(s, async () => (included ? { status: "success" } : { status: "pending" })),
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE))
		unreadable = true
		included = true
		// The failed balance read is retried once, about a second later, before the landing ends unread.
		await waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe("done"), { timeout: 5_000 })
		expect([dialog.queryByRole("button", { name: "Unshield" }), unshields]).toEqual([null, 1])
		dialog.getByText(UNREAD)

		// A wallet that answers a new send with the hash landed unread: that attempt is not the one the page landed.
		unreadable = false
		await app.user.click(dialog.getByRole("button", { name: "Close" }))
		await waitFor(() => expect(disabled(labelRow(LABELS.active).getByRole("button", { name: "Unshield" }))).toBe(false))
		const again = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(again.getByLabelText(/Amount/), "5")
		await app.user.click(again.getByRole("button", { name: "Unshield" }))
		await again.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		// The page reads that hash included again and lands it once more, which ends the wait it started.
		const unshieldRow = () => labelRow(LABELS.active).getByRole("button", { name: "Unshield", hidden: true })
		await waitFor(() => expect(disabled(unshieldRow())).toBe(false))
		expect(screen.getByTestId("action-dialog").dataset.state).toBe("failed")
		// That second landing is the first one's: no notice claims the later attempt moved its amount.
		expect(screen.queryByTestId("landed-notice")).toBeNull()
	})

	test("while an unshield's revert waits, its button says why it is closed, and the landing names the amount that landed, not the one typed since", async () => {
		let included = false
		const app = renderApp({
			poll: 50,
			patch: (s) => ({
				...s,
				clock: { ...s.clock, aztecFinalized: async () => 40 },
				aztec: {
					...s.aztec,
					unshield: async (_from, _a, on) => {
						on.handoff()
						on.sent?.()
						return { txHash: "0x01", status: "reverted", block: 40 }
					},
				},
				receipts: { ...s.receipts, aztec: async () => (included ? { status: "success" } : { status: "pending" }) },
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		await waitFor(() => expect(disabled(dialog.getByRole("button", { name: "Unshield" }))).toBe(true))
		dialog.getByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE))
		await app.user.clear(dialog.getByLabelText(/Amount/))
		await app.user.type(dialog.getByLabelText(/Amount/), "8")
		included = true
		await waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe("done"))
		dialog.getByText("5 USDC")
		expect(dialog.queryByText("8 USDC")).toBeNull()
		dialog.getByText("Your public balance")
		// The dialog that sent it says so; the panel adds nothing.
		expect(screen.queryByTestId("landed-notice")).toBeNull()
	})

	test("an unshield that read reverted and lands after its dialog closed leaves a notice on the panel until dismissed", async () => {
		let included = false
		const app = renderApp({
			poll: 50,
			patch: (s) => ({
				...s,
				clock: { ...s.clock, aztecFinalized: async () => 40 },
				aztec: {
					...s.aztec,
					unshield: async (_from, _a, on) => {
						on.handoff()
						on.sent?.()
						return { txHash: "0x01", status: "reverted", block: 40 }
					},
				},
				receipts: { ...s.receipts, aztec: async () => (included ? { status: "success" } : { status: "pending" }) },
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5.123456")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		included = true
		const notice = within(await screen.findByTestId("landed-notice", undefined, { timeout: 5_000 }))
		notice.getByText(
			/^Your unshield of 5\.123456 USDC read as reverted, but a later block carried it: it landed\. The balances here include it\. Nothing needs sending again: the amount went to your public balance\.$/,
		)
		await app.user.click(notice.getByRole("button", { name: "Dismiss" }))
		expect(screen.queryByTestId("landed-notice")).toBeNull()
	})

	test("an unshield retried after its revert is final, reverting again, ends as sent once the retry is read included", async () => {
		const hashes: Hex[] = ["0x01", "0x02"]
		let included = false
		const app = renderApp({
			poll: 50,
			patch: (s) => ({
				...s,
				clock: { ...s.clock, aztecFinalized: async () => 40 },
				aztec: {
					...s.aztec,
					unshield: async (_from, _a, on) => {
						on.handoff()
						on.sent?.()
						return { txHash: hashes.shift() ?? "0x03", status: "reverted", block: 40 }
					},
				},
				receipts: {
					...s.receipts,
					aztec: async (h) =>
						h === "0x01"
							? { status: "reverted", block: 40, final: true }
							: included
								? { status: "success" }
								: { status: "pending" },
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Unshield")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		// The first revert reads final, which ends the wait it started.
		const sendFromRow = () => labelRow(LABELS.active).getByRole("button", { name: "Send from this label", hidden: true })
		await waitFor(() => expect(disabled(sendFromRow())).toBe(false))
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await waitFor(() => expect(hashes).toEqual([]))
		await dialog.findByText(pageMessageOf("UNSHIELD_REVERTED", FIXTURE_PAGE))
		included = true
		await waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe("done"))
	})

	test.each([
		["TX_DROPPED", "Not confirmed", "DROPPED"],
		// A private send has no public step, so a reverted answer for one is no answer.
		["TX_UNCONFIRMED", "Not confirmed", "REVERTED"],
		["LABEL_ABSENT", "It did not go through", null],
		["LIST_STALE", "It did not go through", null],
		["OVER_NOTE_CAP", "It did not go through", null],
	] as const)("a private send that ends %s is titled %s and says why", async (code, title, fault) => {
		// A null fault is a refusal before the wallet is asked, as the adapter makes when the list or the notes moved.
		const refuse = (s: DataSource): DataSource => ({
			...s,
			aztec: { ...s.aztec, transferPrivate: async () => Promise.reject(new BridgeFailure(code)) },
		})
		const app = renderApp(fault ? {} : { patch: refuse })
		if (fault) app.control.failNext("transferPrivate", fault)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, "Send from this label")
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		const alert = within(await dialog.findByRole("alert"))
		alert.getByText(title)
		alert.getByText(pageMessageOf(code, FIXTURE_PAGE))
		expect(app.control.state().sent.aztec).toBe(fault ? 1 : 0)
	})

	test("a ragequit's amount choices show each sum in full, as its review does", async () => {
		const store = memoryStore()
		createWorld({ chainId: target.l1ChainId, storage: store }).update(
			(s) => void s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: LABELS.active, value: 2_005_000n }),
		)
		const app = renderApp({ store })
		await signIn(app.user)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openDialog(app, LABELS.active, /Leave to Ethereum/)
		await app.user.click(await dialog.findByLabelText(/^42\.005 USDC/))
		await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
		await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.owner)
		await app.user.click(dialog.getByRole("button", { name: "Review" }))
		expect(dialog.getByText("Amount").nextElementSibling?.textContent).toBe("42.005 USDC")
	})
})

const SHIELDED_HERE = "Shielded. It shows under Public notes."
const SHIELDED_THERE = "Shielded. The recipient sees it under Public notes."

describe("the shield dialog", () => {
	const openShield = async (app: ReturnType<typeof renderApp>) => {
		const shield = () => within(screen.getByTestId("public-row")).getByRole("button", { name: "Shield" })
		await waitFor(() => expect(disabled(shield())).toBe(false))
		await app.user.click(shield())
		return within(await screen.findByTestId("action-dialog"))
	}

	test("a dialog opened under one connection does not come back under the next, even for the same account", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		await openShield(app)
		act(() => app.control.disconnectAztec())
		await waitFor(() => expect(screen.queryByTestId("action-dialog")).toBeNull())
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		expect(screen.queryByTestId("action-dialog")).toBeNull()
		expect(app.control.state().sent.aztec).toBe(0)
	})

	test("a shield whose connection ends while it waits to send sends nothing", async () => {
		let release = () => {}
		let entered = false
		const held = new Promise<void>((r) => {
			release = r
		})
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					shield: async (from, a, on) => {
						entered = true
						await held
						return s.aztec.shield(from, a, on)
					},
				},
			}),
		})
		await connectAztec(app.user)
		const dialog = await openShield(app)
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Shield" }))
		await waitFor(() => expect(entered).toBe(true))
		act(() => app.control.disconnectAztec())
		await act(async () => release())
		expect(app.control.state().sent.aztec).toBe(0)
	})

	test("a shield still out closes another row's spend, pointing at the status line that names it", async () => {
		const app = renderApp({ patch: (s) => ({ ...s, aztec: { ...s.aztec, shield: () => new Promise<never>(() => {}) } }) })
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const dialog = await openShield(app)
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Shield" }))
		// The open dialog hides the page behind it from the accessibility tree.
		const send = labelRow(LABELS.active).getByRole("button", { name: "Send from this label", hidden: true })
		await waitFor(() => expect(send.getAttribute("aria-describedby")).toBe(TX_STATUS_ID))
		expect(document.getElementById(TX_STATUS_ID)?.textContent).toMatch(
			/^Shielding 5 USDC into a public note.*Other Aztec actions wait until it lands\.$/,
		)
	})

	test.each([
		["this account, read", ACCOUNTS.aztec, ACCOUNTS.aztec2, false, SHIELDED_HERE],
		["another account, read", ACCOUNTS.aztec2, ACCOUNTS.aztec, false, SHIELDED_THERE],
		["this account, unread", ACCOUNTS.aztec, ACCOUNTS.aztec2, true, UNREAD],
	] as const)(
		"a shield to %s after a retry to the other recipient the wait refused says what it sent",
		async (_, first, retry, unread, said) => {
			let included = false
			let unreadable = false
			const app = renderApp({
				poll: 50,
				patch: (s) => ({
					...s,
					clock: { ...s.clock, aztecFinalized: async () => 40 },
					aztec: {
						...s.aztec,
						balancesByLabel: async (owner) => {
							if (unreadable) throw new Error("the wallet did not answer")
							return s.aztec.balancesByLabel(owner)
						},
						shield: async (_from, _a, on) => {
							on.handoff()
							on.sent?.()
							return { txHash: "0x01", status: "reverted", block: 40 }
						},
					},
					receipts: receiptsReading(s, async () => (included ? { status: "success" } : { status: "pending" })),
				}),
			})
			await connectAztec(app.user)
			const dialog = await openShield(app)
			const to = async (address: AztecAddress) => {
				await app.user.clear(dialog.getByLabelText("To on Aztec"))
				await app.user.type(dialog.getByLabelText("To on Aztec"), address)
			}
			await to(first)
			await app.user.type(dialog.getByLabelText(/Amount/), "5")
			await app.user.click(dialog.getByRole("button", { name: "Shield" }))
			await dialog.findByText(messageOf("TX_REVERTED"))
			await to(retry)
			await app.user.click(dialog.getByRole("button", { name: "Shield" }))
			await dialog.findByText(pageMessageOf("WAIT_FINALITY", FIXTURE_PAGE))
			unreadable = unread
			included = true
			// A failed balance read is retried about a second later before a landing ends unread.
			await dialog.findByText(said, undefined, { timeout: 5_000 })
		},
	)

	test("a shield the public balance no longer covers is refused before the wallet is asked", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		const dialog = await openShield(app)
		await app.user.type(dialog.getByLabelText(/Amount/), "15")
		// Elsewhere, 10 of the 15 the dialog opened with leaves the public balance.
		await act(() =>
			app.source.aztec.shield(ACCOUNTS.aztec, { to: ACCOUNTS.aztec, amount: 10_000_000n }, { epoch: 0, handoff: () => {} }),
		)
		const sent = app.control.state().sent.aztec
		await app.user.click(dialog.getByRole("button", { name: "Shield" }))
		await dialog.findByText(messageOf("OVER_PUBLIC_BALANCE"))
		expect(app.control.state().sent.aztec).toBe(sent)
	})

	test("a shield to this account lands among the public notes, never as a private label, and its Unshield moves part back to the public balance", async () => {
		let release = () => {}
		const held = new Promise<void>((r) => {
			release = r
		})
		const calls: unknown[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					unshieldPublicNotes: async (from, a, on) => {
						calls.push([from, a])
						await held
						return s.aztec.unshieldPublicNotes(from, a, on)
					},
				},
			}),
		})
		await connectAztec(app.user)
		const labels = (await screen.findAllByTestId("label-row")).map((r) => r.dataset.label)
		const notes = new Set((await screen.findAllByTestId("public-note-row")).map((r) => r.dataset.label))
		const dialog = await openShield(app)
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Shield" }))
		await dialog.findByText(SHIELDED_HERE)
		await app.user.click(dialog.getByRole("button", { name: "Close" }))
		const label = await waitFor(() => {
			const born = screen.getAllByTestId("public-note-row").find((r) => !notes.has(r.dataset.label))
			expect(born).toBeDefined()
			return BigInt(born?.dataset.label ?? "")
		})
		// The bot still admits its label, which opens no private spend: it never becomes a label row.
		act(() => app.control.approveBirths())
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		expect(screen.getAllByTestId("label-row").map((r) => r.dataset.label)).toEqual(labels)

		await app.user.click(publicNoteRow(label).getByRole("button", { name: "Unshield" }))
		const unshield = within(await screen.findByTestId("action-dialog"))
		unshield.getByRole("heading", { name: "Unshield public notes" })
		await app.user.type(unshield.getByLabelText(/Amount/), "3")
		await app.user.click(unshield.getByRole("button", { name: "Unshield" }))
		await waitFor(() => expect(calls).toEqual([[ACCOUNTS.aztec, { amount: 3_000_000n, label }]]))
		// The page behind the open dialog is hidden from the accessibility tree.
		const page = screen.getByTestId("connect-panel")
		expect([within(page).getByTestId("public-row").textContent, publicNoteRow(label).getByText("−3 pending")]).toEqual([
			expect.stringContaining("+3 pending"),
			expect.anything(),
		])
		await act(async () => release())
		await unshield.findByText(
			"Unshielded. The amount is in your public balance on Aztec, where you can shield it again or pay a request with it.",
		)
		await app.user.click(unshield.getByRole("button", { name: "Close" }))
		await waitFor(() => expect(within(screen.getByTestId("public-row")).getByText("13")).toBeDefined())
		publicNoteRow(label).getByText("2")
		expect(screen.queryByText(/pending$/)).toBeNull()
	})
})
