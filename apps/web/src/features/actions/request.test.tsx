// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, test, vi } from "vitest"
import { BridgeFailure, messageOf, pageMessageOf, REQUEST_CODE_MESSAGES, revertCopy } from "../../data/errors"
import { fixtureCommitment } from "../../data/fixtures/aztec"
import { ACCOUNTS } from "../../data/fixtures/seed"
import { BN254_P } from "../../data/parse"
import { formatRequestCode } from "../../data/request-code"
import type { AztecPort } from "../../data/ports"
import type { AztecAddress } from "../../data/stack-types"
import { shortHex } from "../../ui"
import { connectAztec, FIXTURE_PAGE, publicNoteRow, renderApp, seededStore } from "../../test-utils/app"
import { CODE_PRIVACY, FIND_CODE_MS, PAYMENT_PUBLIC } from "./RequestDialogs"

/** Every pending record the page held, as each render saw it, and what each send was run with. */
const pending = vi.hoisted(() => ({ seen: [] as unknown[] }))
vi.mock("../../app/useTx", async (actual) => {
	const m = await actual<typeof import("../../app/useTx")>()
	return {
		...m,
		useTx: (...a: Parameters<typeof m.useTx>) => {
			const tx = m.useTx(...a)
			pending.seen.push(tx.activity)
			return {
				...tx,
				run: (...r: Parameters<typeof tx.run>) => {
					pending.seen.push([r[0], r[1], r[3]])
					return tx.run(...r)
				},
			}
		},
	}
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

const ME = ACCOUNTS.aztec
const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled
const direct = { epoch: 0, handoff: () => {} }

async function openDialog(app: ReturnType<typeof renderApp>, name: string, scope: HTMLElement = document.body) {
	await waitFor(() => expect(isDisabled(within(scope).getByRole("button", { name }))).toBe(false))
	await app.user.click(within(scope).getByRole("button", { name }))
	return within(await screen.findByRole("dialog", { name }))
}

/** A request opened from elsewhere and its code, as the fixture wallet lists it. */
async function openedElsewhere(app: ReturnType<typeof renderApp>) {
	await act(() => app.source.aztec.openRequest(ME, direct))
	const codes = await app.source.aztec.requestCodes(ME)
	const opened = codes[codes.length - 1]
	if (!opened) throw new Error("the fixture wallet lists no request")
	return opened
}

/** Pasted, as the field asks: typed key by key, a code's 200-odd characters cost seconds of renders. */
async function pasteCode(app: ReturnType<typeof renderApp>, dialog: ReturnType<typeof within>, code: string) {
	await app.user.click(dialog.getByLabelText("Request code"))
	await app.user.paste(code)
}

async function pay(app: ReturnType<typeof renderApp>, code: string, amount = "5") {
	const dialog = await openDialog(app, "Pay a request", screen.getByTestId("public-row"))
	await pasteCode(app, dialog, code)
	await app.user.type(dialog.getByLabelText(/^Amount/), amount)
	dialog.getByText(PAYMENT_PUBLIC)
	await app.user.click(dialog.getByRole("button", { name: "Pay" }))
	return dialog
}

describe("payment requests", () => {
	test("an opened request shows its code as text, waits in the list with Copy, reads Paid, not final yet once paid from a public balance and Paid once final, its note among the public notes", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		await screen.findByText("No payment requests yet")
		const dialog = await openDialog(app, "Request a payment")
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		const shown = (await dialog.findByTestId("request-code")).textContent
		const [opened] = await app.source.aztec.requestCodes(ME)
		if (!opened) throw new Error("the fixture wallet lists no request")
		expect(shown).toBe(formatRequestCode(app.source.deployment.token, opened))
		dialog.getByText(CODE_PRIVACY)
		await app.user.click(dialog.getByRole("button", { name: "Close" }))

		const rowElement = await screen.findByTestId("request-row")
		const row = within(rowElement)
		await row.findByText("Waiting for payment")
		expect(rowElement.querySelector("span:has(> small)")).toBeNull()
		await app.user.click(row.getByRole("button", { name: "Copy code" }))
		const copied = await navigator.clipboard.readText()
		expect(copied).toBe(shown)
		const paying = await pay(app, copied, "1.234567")
		await paying.findByText(/^Paid\. /)
		await app.user.click(paying.getByRole("button", { name: "Close" }))
		await row.findByText("Paid, not final yet")
		// The exact amount paid, beside its state, as the token logged it.
		expect(rowElement.querySelector("span:has(> small)")?.textContent).toBe("1.234567USDC")
		expect(row.queryByRole("button", { name: "Copy code" })).toBeNull()
		// Three Aztec blocks put the payment's block at the finalized tip.
		act(() => app.control.advance(18))
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await row.findByText("Paid")
		expect(row.queryByText("Paid, not final yet")).toBeNull()
		const { publicBalances, balances, publicNotes, requests } = app.control.state()
		expect([publicBalances, requests.map((r) => r.paid)]).toEqual([[{ owner: ME, amount: "13765433" }], [true]])
		// The paid note is a public note under a label of its own, never a private label a Send could take.
		const paid = publicNotes.filter((b) => b.value === "1234567")
		expect(paid.map((b) => b.owner)).toEqual([ME])
		expect(balances.filter((b) => b.value === "1234567")).toEqual([])
		const label = BigInt(paid[0]?.label ?? "0")
		const note = await waitFor(() => publicNoteRow(label))
		expect(note.getAllByRole("button").map((b) => b.textContent)).toEqual(["Unshield"])
		expect(screen.queryAllByTestId("label-row").map((r) => r.dataset.label)).not.toContain(label.toString())
	})

	test("an entry delivered to this account that does not open for it gets no row and no Copy code; this account's own request still shows", async () => {
		const other = ACCOUNTS.aztec2
		const opening = { label: 0x11n, randomness: 0x22n }
		const ownCommitment = fixtureCommitment({ owner: BigInt(ME), ...opening })
		const txHash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const
		const store = seededStore((s) => {
			s.requests = [
				{
					owner: other,
					deliveredTo: ME,
					commitment: fixtureCommitment({ owner: BigInt(other), ...opening }),
					key: 0x33n,
					...opening,
					ephX: 0x55n,
					txHash: txHash(1),
				},
				{ owner: ME, commitment: ownCommitment, key: 0x44n, ...opening, ephX: 0x66n, txHash: txHash(2) },
			]
		})
		const app = renderApp({ store })
		await connectAztec(app.user)
		const rows = await screen.findAllByTestId("request-row")
		expect(rows.map((r) => r.dataset.commitment)).toEqual([ownCommitment.toString()])
		const row = within(rows[0] as HTMLElement)
		await row.findByText("Waiting for payment")
		expect(screen.getAllByRole("button", { name: "Copy code" })).toHaveLength(1)
		await app.user.click(row.getByRole("button", { name: "Copy code" }))
		expect(await navigator.clipboard.readText()).toBe(
			formatRequestCode(app.source.deployment.token, { commitment: ownCommitment, key: 0x44n, ephX: 0x66n }),
		)
	})

	test.each([
		["Waiting for payment", { status: "waiting" }],
		["Paid", { status: "paid", amount: 1n, final: true }],
	] as const)(
		"a row that read %s reads Status unknown once a later poll fails, and keeps it while the next poll runs",
		async (shown, first) => {
			let reads = 0
			// The poll after the failure never answers, so the row must hold the failure through it.
			const requestStatus = async () => {
				reads++
				if (reads === 1) return first
				if (reads === 2) throw new Error("node down")
				return new Promise<never>(() => {})
			}
			const app = renderApp({ poll: 50, patch: (s) => ({ ...s, receipts: { ...s.receipts, requestStatus } }) })
			await connectAztec(app.user)
			await act(() => app.source.aztec.openRequest(ME, direct))
			const rowElement = await screen.findByTestId("request-row")
			const row = within(rowElement)
			await row.findByText(shown)
			await row.findByText("Status unknown", undefined, { timeout: 4_000 })
			await waitFor(() => expect(reads).toBeGreaterThanOrEqual(3))
			row.getByText("Status unknown")
			// The last answer's amount never stands beside a failure.
			expect(rowElement.querySelector("span:has(> small)")).toBeNull()
		},
	)

	test("a row whose scan goes on at the next poll reads Checking and copies its code", async () => {
		const status = vi.fn(async () => ({ status: "checking" }) as const)
		const app = renderApp({ poll: 50, patch: (s) => ({ ...s, receipts: { ...s.receipts, requestStatus: status } }) })
		await connectAztec(app.user)
		await act(() => app.source.aztec.openRequest(ME, direct))
		const rowElement = await screen.findByTestId("request-row")
		// The row reads Checking from the status's answer, not from before it.
		await waitFor(() => expect(status).toHaveBeenCalled())
		await act(() => status.mock.results[0]?.value)
		await waitFor(() => expect(rowElement.dataset.status).toBe("checking"))
		const row = within(rowElement)
		row.getByText("Checking")
		await app.user.click(row.getByRole("button", { name: "Copy code" }))
		const [opened] = await app.source.aztec.requestCodes(ME)
		if (!opened) throw new Error("the fixture wallet lists no request")
		expect(await navigator.clipboard.readText()).toBe(formatRequestCode(app.source.deployment.token, opened))
	})

	test("a row whose status cannot be read still copies its code", async () => {
		const app = renderApp({
			poll: 50,
			patch: (s) => ({
				...s,
				receipts: {
					...s.receipts,
					requestStatus: async () => {
						throw new Error("node down")
					},
				},
			}),
		})
		await connectAztec(app.user)
		await act(() => app.source.aztec.openRequest(ME, direct))
		const row = within(await screen.findByTestId("request-row"))
		await row.findByText("Status unknown")
		await app.user.click(row.getByRole("button", { name: "Copy code" }))
		const [opened] = await app.source.aztec.requestCodes(ME)
		if (!opened) throw new Error("the fixture wallet lists no request")
		expect(await navigator.clipboard.readText()).toBe(formatRequestCode(app.source.deployment.token, opened))
	})

	test("the opening shows its own code when the wallet lists an older request first", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		const older = await openedElsewhere(app)
		const dialog = await openDialog(app, "Request a payment")
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		const shown = (await dialog.findByTestId("request-code")).textContent
		const [first, newer] = await app.source.aztec.requestCodes(ME)
		if (!newer) throw new Error("the fixture wallet lists one request")
		expect([first?.commitment, shown]).toEqual([older.commitment, formatRequestCode(app.source.deployment.token, newer)])
	})

	test("an opening the page lands later, on a Refresh, shows its own code", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					openRequest: async (from, on) => {
						const { txHash } = await s.aztec.openRequest(from, on)
						if (!txHash) throw new Error("the fixture wallet named no transaction")
						return { txHash, status: "dropped" }
					},
				},
			}),
		})
		await connectAztec(app.user)
		const dialog = await openDialog(app, "Request a payment")
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		await dialog.findByText(pageMessageOf("TX_DROPPED", FIXTURE_PAGE))
		// The page's own Refresh, behind the open dialog: a pointer cannot reach it there.
		fireEvent.click(screen.getByRole("button", { name: "Refresh", hidden: true }))
		const shown = (await dialog.findByTestId("request-code")).textContent
		const [opened] = await app.source.aztec.requestCodes(ME)
		if (!opened) throw new Error("the fixture wallet lists no request")
		expect(shown).toBe(formatRequestCode(app.source.deployment.token, opened))
	})

	test("an opening whose balances fail to read once it lands still shows its code", async () => {
		let unreadable = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: async (owner) => {
						if (unreadable) throw new Error("the wallet did not answer")
						return s.aztec.balancesByLabel(owner)
					},
				},
			}),
		})
		await connectAztec(app.user)
		const dialog = await openDialog(app, "Request a payment")
		unreadable = true
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		const shown = (await dialog.findByTestId("request-code", undefined, { timeout: 5_000 })).textContent
		const [opened] = await app.source.aztec.requestCodes(ME)
		if (!opened) throw new Error("the fixture wallet lists no request")
		expect(shown).toBe(formatRequestCode(app.source.deployment.token, opened))
	})

	test("another token's code is refused as pasted; a wrong key and a paid request are refused before anything is sent", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		const opened = await openedElsewhere(app)
		const other = `0x${"0b2d".padEnd(64, "0")}` as AztecAddress
		const dialog = await openDialog(app, "Pay a request", screen.getByTestId("public-row"))
		await pasteCode(app, dialog, formatRequestCode(other, opened))
		dialog.getByText(REQUEST_CODE_MESSAGES.token)
		expect(isDisabled(dialog.getByRole("button", { name: "Enter a valid request code" }))).toBe(true)
		const fields = formatRequestCode(app.source.deployment.token, opened).split(":").slice(1, 4)
		await app.user.clear(dialog.getByLabelText("Request code"))
		await pasteCode(app, dialog, ["ppreq1", ...fields].join(":"))
		dialog.getByText(REQUEST_CODE_MESSAGES.generation)
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))

		const sent = app.control.state().sent.aztec
		const wrongKey = await pay(app, formatRequestCode(app.source.deployment.token, { ...opened, key: opened.key + 1n }))
		await wrongKey.findByText("If the request was just made, wait a minute and retry; otherwise ask the recipient for a new code.")
		await app.user.click(wrongKey.getByRole("button", { name: "Cancel" }))
		const wrongEph = await pay(app, formatRequestCode(app.source.deployment.token, { ...opened, ephX: opened.ephX + 1n }))
		await wrongEph.findByText(messageOf("REQUEST_UNKNOWN"))
		await app.user.click(wrongEph.getByRole("button", { name: "Cancel" }))
		await act(() => app.source.aztec.payRequest(ME, { code: opened, amount: 1_000_000n }, direct))
		const paid = await pay(app, formatRequestCode(app.source.deployment.token, opened))
		await paid.findByText(messageOf("REQUEST_PAID"))
		expect(app.control.state().sent.aztec).toBe(sent + 1)
	})

	test("a wallet that cannot decode private events: the list says so, opening and paying stay open, and the opening says why it shows no code", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: { ...s.aztec, requestCodes: async () => Promise.reject(new BridgeFailure("EVENTS_UNREADABLE")) },
			}),
		})
		await connectAztec(app.user)
		expect((await screen.findByTestId("requests-unreadable")).textContent).toContain(pageMessageOf("EVENTS_UNREADABLE", FIXTURE_PAGE))
		expect(isDisabled(within(screen.getByTestId("public-row")).getByRole("button", { name: "Pay a request" }))).toBe(false)
		const dialog = await openDialog(app, "Request a payment")
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		await waitFor(() => expect(screen.getByRole("dialog", { name: "Request a payment" }).dataset.state).toBe("done"))
		// Inside the client's 1 s retry backoff: an answer only a newer wallet changes is not retried.
		await dialog.findByText("The request is open, but its code cannot be shown", undefined, { timeout: 500 })
		expect(app.control.state().requests).toHaveLength(1)
	})

	test("the fixture refuses what the token refuses: a paused intake before anything is sent or in the public step, and a payment outside u128", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		const opened = await openedElsewhere(app)
		act(() => app.control.pauseIntake(true))
		const sent = app.control.state().sent.aztec
		const dialog = await openDialog(app, "Request a payment")
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		await dialog.findByText(messageOf("INTAKE_PAUSED"))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))
		const paying = await pay(app, formatRequestCode(app.source.deployment.token, opened))
		await paying.findByText(messageOf("PAYMENT_PAUSED"))
		await expect(app.source.aztec.shield(ME, { to: ME, amount: 1n }, direct)).rejects.toMatchObject({ code: "INTAKE_PAUSED" })
		act(() => app.control.pauseIntake(false))
		for (const amount of [0n, 1n << 128n])
			await expect(app.source.aztec.payRequest(ME, { code: opened, amount }, direct)).rejects.toMatchObject({
				code: "PAYMENT_AMOUNT_INVALID",
			})
		for (const code of [
			{ ...opened, commitment: BN254_P },
			{ ...opened, key: BN254_P },
		])
			await expect(app.source.aztec.payRequest(ME, { code, amount: 0n }, direct)).rejects.toThrow(RangeError)
		expect(app.control.state().sent.aztec).toBe(sent)
		const balance = await app.source.aztec.publicBalance(ME)
		const pausedLate = { epoch: 0, handoff: () => app.control.pauseIntake(true) }
		await expect(act(() => app.source.aztec.payRequest(ME, { code: opened, amount: 1n }, pausedLate))).resolves.toMatchObject({
			status: "reverted",
			reason: "intake changed",
		})
		expect([await app.source.aztec.publicBalance(ME), app.control.state().requests.some((r) => r.paid)]).toEqual([balance, false])
		act(() => app.control.pauseIntake(false))
		await expect(act(() => app.source.aztec.payRequest(ME, { code: opened, amount: 1n }, direct))).resolves.toMatchObject({
			status: "success",
		})
		expect([await app.source.aztec.publicBalance(ME), app.control.state().sent.aztec]).toEqual([balance - 1n, sent + 2])
	})

	// Fails if a payment that reverted says nothing was charged or sends the payer for a new code while a block to come can
	// still carry it.
	test("a payment that reverts in public on a changed intake says it can still land and asks for no new code before then", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					payRequest: async () => ({ txHash: "0x01", status: "reverted", block: 9, reason: "Assertion failed: intake changed" }),
				},
			}),
		})
		await connectAztec(app.user)
		const dialog = await pay(app, formatRequestCode(app.source.deployment.token, { commitment: 0xc0n, key: 0x4en, ephX: 0x5en }))
		await dialog.findByText(revertCopy("intake changed") as string)
		dialog.getByText(messageOf("PAYMENT_REVERTED"))
		const text = screen.getByTestId("action-dialog").textContent
		expect([/Assertion failed|nothing was charged|Try again/.test(text ?? "")]).toEqual([false])
	})

	// Fails if a payment from one account shows nothing while a send from another may still land: switching accounts would
	// read as that send having failed.
	test("a send from another account that may still land is shown before paying", async () => {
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
		act(() => app.control.shareSecondAccount())
		await app.user.click(screen.getByTestId("connect-button"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-confirm"))
		await waitFor(() => expect(screen.getAllByTestId("aztec-account")).toHaveLength(2))
		const pick = (address: string) =>
			app.user.click(screen.getAllByTestId("aztec-account").find((t) => t.dataset.address === address) as HTMLElement)
		await pick(ACCOUNTS.aztec2)
		const request = await openDialog(app, "Request a payment")
		await app.user.click(request.getByRole("button", { name: "Create the code" }))
		await request.findByText("Not confirmed")
		await app.user.keyboard("{Escape}")
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
		await pick(ME)
		const paying = await openDialog(app, "Pay a request", screen.getByTestId("public-row"))
		paying.getByText("A send from another account may still land")
		paying.getByText(new RegExp(shortHex(ACCOUNTS.aztec2)))
		await app.user.keyboard("{Escape}")
		const shielding = await openDialog(app, "Shield", screen.getByTestId("public-row"))
		shielding.getByText("A send from another account may still land")
	})

	test("a wallet that cannot decode private events is not asked again on the poll", async () => {
		let reads = 0
		const requestCodes = async () => {
			reads++
			throw new BridgeFailure("EVENTS_UNREADABLE")
		}
		const app = renderApp({ poll: 50, patch: (s) => ({ ...s, aztec: { ...s.aztec, requestCodes } }) })
		await connectAztec(app.user)
		await screen.findByTestId("requests-unreadable")
		const settled = reads
		await new Promise((r) => setTimeout(r, 300))
		expect(reads).toBe(settled)
	})

	const silent: [string, AztecPort["requestCodes"]][] = [
		["lists nothing", async () => []],
		["never answers", () => new Promise(() => {})],
	]
	test.each(silent)("the opening's dialog stops waiting past its time limit when the wallet %s", async (_, requestCodes) => {
		const app = renderApp({ patch: (s) => ({ ...s, aztec: { ...s.aztec, requestCodes } }) })
		await connectAztec(app.user)
		const dialog = await openDialog(app, "Request a payment")
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		await dialog.findByText("Waiting for your wallet to list the code")
		act(() => app.control.advance(FIND_CODE_MS / 12_000 + 1))
		await dialog.findByText("Your wallet has not listed the code yet")
	})

	test("no pending record and no app log holds a request's key", async () => {
		const logs: unknown[] = []
		for (const level of ["log", "info", "warn", "error", "debug"] as const)
			vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void logs.push(a))
		pending.seen.length = 0
		const app = renderApp()
		await connectAztec(app.user)
		const dialog = await openDialog(app, "Request a payment")
		await app.user.click(dialog.getByRole("button", { name: "Create the code" }))
		await dialog.findByTestId("request-code")
		await app.user.click(dialog.getByRole("button", { name: "Close" }))
		const [opened] = await app.source.aztec.requestCodes(ME)
		if (!opened) throw new Error("no request opened")
		const code = formatRequestCode(app.source.deployment.token, opened)
		const failed = await pay(app, formatRequestCode(app.source.deployment.token, { ...opened, key: opened.key + 1n }))
		await failed.findByText(messageOf("REQUEST_UNKNOWN"))
		await app.user.click(failed.getByRole("button", { name: "Cancel" }))
		const paid = await pay(app, code)
		await paid.findByText(/^Paid\. /)

		const text = JSON.stringify([pending.seen, logs], (_k, v: unknown) => (typeof v === "bigint" ? `${v}n ${v.toString(16)}` : v))
		expect(pending.seen.some((r) => r !== null && !Array.isArray(r))).toBe(true)
		for (const key of [opened.key, opened.key + 1n]) {
			expect(text).not.toContain(key.toString())
			expect(text.toLowerCase()).not.toContain(key.toString(16))
		}
	})
})
