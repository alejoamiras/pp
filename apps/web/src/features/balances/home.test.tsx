// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { withRoot } from "../../test-utils/record"
import type { PoolNoteView } from "../../data/stack-types"
import { pageOffers } from "../../data/capabilities"
import { AllowListError, BridgeFailure, messageOf, pageMessageOf } from "../../data/errors"
import { LABELS } from "../../data/fixtures/seed"
import { clickSignIn, connectAztec, labelRow, noteRow, publicNoteRow, renderApp, signIn } from "../../test-utils/app"
import { PUBLIC_NOTES_LINE } from "./PublicNotes"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { RECOVERY_PLAIN, RECOVERY_PLAIN_SPEND_WALLET } from "../../app/copy"

afterEach(cleanup)

const note = (commitment: bigint, value: bigint, status: PoolNoteView["status"]): PoolNoteView => ({
	commitment,
	label: commitment * 1_000_003n,
	value,
	asset: "0x00000000000000000000000000000000000a55e7",
	status,
})

const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled
const reasonOf = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent
/** The allow-list line whose badge reads `state`, as one sentence. */
const allowLine = async (state: string) => (await screen.findByText(state)).parentElement?.textContent

describe("home", () => {
	test("no bridge for pending, revoked, exiting or zero-value notes; only an approved note with a value offers one", async () => {
		const notes = [
			note(1n, 100n, "approved"),
			note(2n, 25n, "pending"),
			note(3n, 9n, "revoked"),
			note(4n, 9n, "exiting"),
			note(5n, 0n, "approved"),
		]
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: { ...s.sessions, open: async (a) => ({ ...(await s.sessions.open(a)), notes: async () => notes }) },
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		noteRow(1n).getByRole("button", { name: "Bridge to Aztec" })
		for (const [c, status, reason] of [
			[2n, "Not approved yet", "The pool has not approved this note"],
			[3n, "Approval withdrawn", "The pool withdrew this note's approval; it can return"],
			[4n, "Leaving the pool", "This note is leaving the pool; it can return after a reorg"],
		] as const) {
			const row = noteRow(c)
			row.getByText(status)
			row.getByText(reason)
			expect(row.queryByRole("button", { name: "Bridge to Aztec" })).toBeNull()
		}
		expect(screen.queryAllByTestId("note-row").map((r) => r.dataset.commitment)).not.toContain("5")
		screen.getByText("1 empty note (left by bridging a whole note) not shown.")
	})

	test("a session without a bridge part still lists the notes, and each bridge button says why it is closed", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					open: async (a) => ({
						...(await s.sessions.open(a)),
						records: () => Promise.reject(new BridgeFailure("BRIDGE_UNAVAILABLE")),
					}),
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		const bridge = await waitFor(() => noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
		expect(isDisabled(bridge)).toBe(true)
		expect(reasonOf(bridge)).toBe(messageOf("BRIDGE_UNAVAILABLE"))
	})

	test("a grant that leaves out part of the token's request says so, shows nothing an earlier grant read, and a full grant restores it", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		const pub = () => within(screen.getByTestId("public-row"))
		await waitFor(() => pub().getByText("15"))
		screen.getByText(/USDC private/)
		await app.user.click(screen.getByTestId("disconnect-button"))
		app.control.declineNextGrant()
		await connectAztec(app.user)
		await screen.findByText(/did not allow everything this page asks for on the token contract/)
		screen.getByText(/Nothing is lost: disconnect, connect again, and allow the whole request\./)
		expect(pub().queryByText("15")).toBeNull()
		expect(screen.queryByText(/USDC private/)).toBeNull()
		await app.user.click(screen.getByTestId("disconnect-button"))
		await connectAztec(app.user)
		await waitFor(() => pub().getByText("15"))
		await screen.findAllByTestId("label-row")
	})

	test("labels read up to the page's bound list what was read under a notice that the list is cut; a whole list has none", async () => {
		let complete = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: { ...s.aztec, balancesByLabel: async (o) => ({ ...(await s.aztec.balancesByLabel(o)), complete }) },
			}),
		})
		await connectAztec(app.user)
		await screen.findByText("Not every label is listed")
		screen.getByText(/labels received later are missing from Notes and from the total/)
		expect((await screen.findAllByTestId("label-row")).length).toBeGreaterThan(0)
		complete = true
		await app.user.click(screen.getByTestId("disconnect-button"))
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		expect(screen.queryByText("Not every label is listed")).toBeNull()
	})

	test("ABSENT closes Send and Unshield with its reason, ragequit stays open, the list's age is chain time, and no age closes a label", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		expect(await allowLine("Allow list #128")).toBe("Allow list #128 posted 4 min ago (chain time)")
		// A bridged label dropped from the list; a shield not yet in it is no private label at all.
		const row = labelRow(LABELS.revoked)
		row.getByText("Not enabled yet")
		expect(reasonOf(row.getByRole("button", { name: "Send from this label" }))).toBe(
			"Send and Unshield open once the label is in the allow list",
		)
		expect(isDisabled(row.getByRole("button", { name: "Unshield" }))).toBe(true)
		expect(isDisabled(row.getByRole("button", { name: /Leave to Ethereum/ }))).toBe(false)
		row.getByRole("button", { name: "Check again" })
		expect(screen.queryAllByTestId("label-row").map((r) => r.dataset.label)).not.toContain(LABELS.shielded.toString())
		expect(isDisabled(labelRow(LABELS.active).getByRole("button", { name: "Send from this label" }))).toBe(false)

		// No record ages out: half an hour of chain time later the same list still opens a spend.
		act(() => app.control.advance(150))
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		expect(await allowLine("Allow list #128")).toBe("Allow list #128 posted 34 min ago (chain time)")
		labelRow(LABELS.active).getByText("Enabled")
		expect(isDisabled(labelRow(LABELS.active).getByRole("button", { name: "Unshield" }))).toBe(false)
	})

	test("a public note's row offers Unshield alone, never Send, Withdraw or ragequit, even once the list admits its label", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		const section = within(await screen.findByTestId("public-notes"))
		section.getByText(PUBLIC_NOTES_LINE)
		expect(section.getByText(/USDC in public notes$/).parentElement?.textContent).toMatch(/^12\.5\s*USDC in public notes$/)
		const offered = () =>
			publicNoteRow(LABELS.shielded)
				.getAllByRole("button")
				.map((b) => [b.textContent, isDisabled(b)])
		expect(offered()).toEqual([["Unshield", false]])
		act(() => app.control.approveBirths())
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		expect(await allowLine("Allow list #129")).toMatch(/^Allow list #129 posted/)
		expect(offered()).toEqual([["Unshield", false]])
		for (const name of [/Send/, /Withdraw/, /Leave to Ethereum/])
			expect(publicNoteRow(LABELS.shielded).queryByRole("button", { name })).toBeNull()
		expect(screen.queryAllByTestId("label-row").map((r) => r.dataset.label)).not.toContain(LABELS.shielded.toString())
	})

	// Fails if a page that bundles no exit co-signer leaves a send open, says it moves funds, offers the pool deposit or
	// stops reading the balances.
	test("a page with no exit co-signer shows balances only, says why, and closes every send with that sentence", async () => {
		const app = renderApp({ build: { noExitCosigner: true } })
		const why = messageOf("READ_ONLY")
		expect(screen.getByTestId("page-purpose").textContent).toBe(why)
		await signIn(app.user)
		await connectAztec(app.user)
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		await waitFor(() => screen.getByTestId("public-row"))
		// Every button but the page's navigation and its reads, so a send this list does not name is checked too.
		const open = ["Balances", "Exits", "Details", "Refresh", "Copy address", "Disconnect", "Sign out"]
		const sends = screen.getAllByRole("button").filter((b) => !open.includes(b.textContent ?? ""))
		const names = ["Bridge to Aztec", "Withdraw to Ethereum", "Leave to Ethereum (ragequit)", "Send", "Send from this label"]
		const shown = [...names, "Unshield", "Shield", "Request a payment", "Pay a request"]
		expect(shown.filter((name) => !sends.some((b) => b.textContent?.startsWith(name)))).toEqual([])
		for (const button of sends) {
			expect(isDisabled(button), button.textContent ?? "").toBe(true)
			expect(reasonOf(button), button.textContent ?? "").toBe(why)
		}
		expect(screen.queryByRole("button", { name: "Mint and deposit" })).toBeNull()
	})

	// Fails if the panel's Send opens where the build refuses the multi-label send its plan may dispatch: the port would
	// refuse it only after the user's Confirm.
	test("where the wallet seals each send, a build refusing the multi-label send alone closes the panel's Send with that refusal", async () => {
		if (CHECKED_HUB === undefined) throw new Error("this build bundles the checked hub's policy")
		const checkedHub = { ...CHECKED_HUB, refused: { ...CHECKED_HUB.refused, transferLabels: "UNSIGNED_OUTPUTS" as const } }
		const app = renderApp({ build: { checkedHub, claimS1: true } })
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		const send = screen.getByRole("button", { name: "Send" })
		await waitFor(() => expect(reasonOf(send)).toBe(pageMessageOf("UNSIGNED_OUTPUTS", pageOffers(app.source.deployment))))
		expect(isDisabled(send)).toBe(true)
	})

	// Fails if a page whose checked hub leaves no way into a public balance offers a payment request nothing on it can pay.
	test("a checked hub's page closes Request a payment with its reason", async () => {
		const app = renderApp({ build: { checkedHub: CHECKED_HUB } })
		await connectAztec(app.user)
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		const request = () => screen.getByRole("button", { name: "Request a payment" })
		await waitFor(() => expect(isDisabled(request())).toBe(true))
		expect(reasonOf(request())).toBe(messageOf("REQUESTS_UNPAYABLE"))
		expect(reasonOf(request())).toMatch(/public balance/)
	})

	// Fails if a checked hub's page, which refuses Unshield, promises Unshield in its legend or a label row, or names Send
	// or the withdrawal other than where its wallet seals them: only claims that publish an S1 let such a page's private
	// spends out.
	test.each([
		{ build: "whose wallet seals Send and the withdrawal", b: { checkedHub: CHECKED_HUB, claimS1: true as const }, send: true },
		{ build: "whose claims publish no S1", b: { checkedHub: CHECKED_HUB }, send: false },
	])("a checked hub's page $build names Send and the withdrawal in its legend and label rows only there", async ({ b, send }) => {
		const app = renderApp({ build: b })
		await connectAztec(app.user)
		await waitFor(() => labelRow(LABELS.revoked).getByText("Not enabled yet"))
		const legend = screen.getByRole("region", { name: "Label states" }).textContent
		expect(/Send and Withdraw to Ethereum work\./.test(legend ?? "")).toBe(send)
		expect(/\bSend\b|Withdraw to Ethereum/.test(legend ?? "")).toBe(send)
		expect(legend).not.toMatch(/Unshield/)
		for (const row of screen.getAllByTestId("label-row")) expect(row.textContent).not.toMatch(/Send and Unshield (work|open|wait)/)
		// A fresh read of a label not yet in would open nothing where neither spend is offered.
		expect(labelRow(LABELS.revoked).queryByRole("button", { name: "Check again" }) !== null).toBe(send)
	})

	// Fails if a page that offers exits loses its words for leaving, ragequit or a withdrawal; a checked hub that refuses
	// the withdrawals still offers the ragequit, and with it the way back to Ethereum the header and the recovery
	// sentence promise, and where its wallet seals the label's withdrawal, that withdrawal's words too, never the public
	// balance's.
	test.each([
		{ build: "exits", b: {}, exits: true, privateExits: true, ragequit: true, recovery: RECOVERY_PLAIN },
		{
			build: "a checked hub that refuses the withdrawals",
			b: { checkedHub: CHECKED_HUB },
			exits: false,
			privateExits: false,
			ragequit: true,
			recovery: RECOVERY_PLAIN,
		},
		{
			build: "a checked hub whose wallet seals the label's withdrawal",
			b: { checkedHub: CHECKED_HUB, claimS1: true as const },
			exits: false,
			privateExits: true,
			ragequit: true,
			recovery: RECOVERY_PLAIN_SPEND_WALLET,
		},
	])("a page with $build describes leaving only where it offers it", async ({ b, exits, privateExits, ragequit, recovery }) => {
		const app = renderApp({ build: b })
		const page = () => document.body.textContent ?? ""
		screen.getByText(
			ragequit
				? "Move labelled funds between the pool on Ethereum and Aztec."
				: "Move labelled funds from the pool on Ethereum to Aztec.",
		)
		screen.getByText(recovery)
		await connectAztec(app.user)
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		await waitFor(() => screen.getByTestId("public-row"))
		await waitFor(() => screen.getByText(/^Usable on Aztec/))
		const leaving = [
			[/Withdraw to Ethereum does not show the label/, privateExits],
			[/Withdrawing from here shows no label/, exits],
			[/protected exit to Ethereum/, privateExits],
		] as const
		for (const [words, shown] of leaving) expect(words.test(page()), String(words)).toBe(shown)
		expect(/Ragequit is public/.test(page())).toBe(ragequit)
		const shield = () => within(screen.getByTestId("public-row")).getByRole<HTMLButtonElement>("button", { name: "Shield" })
		await waitFor(() => expect(shield().disabled).toBe(false))
		await app.user.click(shield())
		const dialog = await screen.findByTestId("action-dialog")
		expect(/protected exit to Ethereum/.test(dialog.textContent ?? "")).toBe(privateExits)
	})

	// Fails if a page that refuses opening a payment request says, when the wallet can't list request codes, that the
	// user can still open one.
	test.each([
		{ build: "exits", b: {}, opens: true },
		{ build: "a checked hub", b: { checkedHub: CHECKED_HUB }, opens: false },
	])("on a page with $build, codes the wallet can't list say requests can still be opened: $opens", async ({ b, opens }) => {
		const app = renderApp({
			build: b,
			patch: (s) => ({
				...s,
				aztec: { ...s.aztec, requestCodes: async () => Promise.reject(new BridgeFailure("EVENTS_UNREADABLE")) },
			}),
		})
		await connectAztec(app.user)
		const unreadable = await screen.findByTestId("requests-unreadable")
		expect(/open/.test(unreadable.textContent ?? "")).toBe(opens)
	})

	test("a reset list reads as being reset and closes every spend with no Check again; Refresh after the next post opens them", async () => {
		const app = renderApp()
		await connectAztec(app.user)
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		act(() => app.control.resetAllowList())
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		expect(await allowLine("Allow list #129 being reset")).toBe("Allow list #129 being reset wait for its next post")
		await waitFor(() => labelRow(LABELS.active).getByText("Allow list being reset"))
		const active = labelRow(LABELS.active)
		for (const name of ["Send from this label", "Withdraw to Ethereum"])
			expect(reasonOf(active.getByRole("button", { name }))).toBe("Send and Unshield wait for the next allow-list post")
		expect(isDisabled(active.getByRole("button", { name: /Leave to Ethereum/ }))).toBe(false)
		expect(active.queryByRole("button", { name: "Check again" })).toBeNull()
		await app.user.click(screen.getByRole("button", { name: "Details" }))
		within(await screen.findByRole("dialog")).getByText("Not now: the list is being reset; wait for its next post")
		await app.user.keyboard("{Escape}")

		act(() => app.control.approveBirths())
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		expect(await allowLine("Allow list #130")).toBe("Allow list #130 posted just now (chain time)")
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		for (const name of ["Send from this label", "Withdraw to Ethereum"])
			expect(isDisabled(labelRow(LABELS.active).getByRole("button", { name }))).toBe(false)
	})

	test("a list failure the adapter holds goes before a label's earlier Enabled, so its spends close", async () => {
		let held = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				allowList: {
					...s.allowList,
					check: (view, label) =>
						held ? Promise.reject(new AllowListError("LIST_MISMATCH", 5_000)) : s.allowList.check(view, label),
				},
			}),
		})
		await connectAztec(app.user)
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		held = true
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await waitFor(() => labelRow(LABELS.active).getByText("Allow list does not match the chain"))
		for (const name of ["Send from this label", "Unshield", "Withdraw to Ethereum"])
			expect(isDisabled(labelRow(LABELS.active).getByRole("button", { name }))).toBe(true)
	})

	test("a list that failed its check closes the spends with its own words and is tried again; only a stop offers Check again, and Cancel stops a check", async () => {
		let progress: ((p: { hashed: number; total: number } | null) => void) | null = null
		const cancel = vi.fn()
		const checkAgain = vi.fn(() => true)
		let code: "LIST_MISMATCH" | "LIST_CANCELLED" = "LIST_MISMATCH"
		const app = renderApp({
			patch: (s) => ({
				...s,
				allowList: {
					...s.allowList,
					check: async () => Promise.reject(new AllowListError(code, code === "LIST_MISMATCH" ? 5_000 : 0)),
					onProgress: (f) => {
						progress = f
						return () => {}
					},
					cancel,
					checkAgain,
				},
			}),
		})
		await connectAztec(app.user)
		const row = await waitFor(() => labelRow(LABELS.active))
		await waitFor(() => row.getByText("Allow list does not match the chain"))
		row.getByText(messageOf("LIST_MISMATCH"), { exact: false })
		expect(isDisabled(row.getByRole("button", { name: "Send from this label" }))).toBe(true)
		expect(isDisabled(row.getByRole("button", { name: /Leave to Ethereum/ }))).toBe(false)
		row.getByText("Trying again shortly")
		expect(row.queryByRole("button", { name: "Check again" })).toBeNull()
		code = "LIST_CANCELLED"
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await waitFor(() => labelRow(LABELS.active).getByText("Check stopped"))
		expect(labelRow(LABELS.active).queryByText("Trying again shortly")).toBeNull()
		await app.user.click(labelRow(LABELS.active).getByRole("button", { name: "Check again" }))
		expect(checkAgain).toHaveBeenCalledOnce()

		act(() => progress?.({ hashed: 1_000, total: 262_143 }))
		const line = await screen.findByTestId("allow-list-progress")
		expect(line.textContent).toContain("1,000 of 262,143 hashed")
		await app.user.click(within(line).getByRole("button", { name: "Cancel" }))
		expect(cancel).toHaveBeenCalledOnce()
		act(() => progress?.(null))
		expect(screen.queryByTestId("allow-list-progress")).toBeNull()
	})

	test.each([
		["LIST_TIMEOUT", "Allow list timed out", false, true],
		["LIST_OVERSIZED", "Allow list too large", false, true],
		["LIST_CANCELLED", "Check stopped", true, false],
		["LIST_UNAVAILABLE", "Allow list unavailable", false, true],
		["LIST_LOADING", "Loading the allow list", false, false],
	] as const)(
		"a first check that ends %s says %s and closes the spends; Check again only after a stop, and a retried list says so",
		async (code, text, again, retried) => {
			const app = renderApp({
				patch: (s) => ({ ...s, allowList: { ...s.allowList, check: async () => Promise.reject(new AllowListError(code)) } }),
			})
			await connectAztec(app.user)
			await waitFor(() => labelRow(LABELS.active).getByText(text))
			const row = labelRow(LABELS.active)
			row.getByText(messageOf(code), { exact: false })
			for (const name of ["Send from this label", "Unshield"]) expect(isDisabled(row.getByRole("button", { name }))).toBe(true)
			expect(isDisabled(row.getByRole("button", { name: /Leave to Ethereum/ }))).toBe(false)
			expect(row.queryByRole("button", { name: "Check again" }) !== null).toBe(again)
			expect(row.queryByText("Trying again shortly") !== null).toBe(retried)
		},
	)

	test("an unavailable list after an Enabled check keeps Enabled and its spends open", async () => {
		let calls = 0
		let down = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				allowList: {
					...s.allowList,
					check: (view, label) => {
						if (label === LABELS.active) calls++
						return down ? Promise.reject(new AllowListError("LIST_UNAVAILABLE")) : s.allowList.check(view, label)
					},
				},
			}),
		})
		await connectAztec(app.user)
		await waitFor(() => labelRow(LABELS.active).getByText("Enabled"))
		const before = calls
		down = true
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await waitFor(() => expect(calls).toBeGreaterThan(before))
		await act(() => new Promise((r) => setTimeout(r, 20)))
		labelRow(LABELS.active).getByText("Enabled")
		expect(screen.queryByText("Allow list unavailable")).toBeNull()
		expect(isDisabled(labelRow(LABELS.active).getByRole("button", { name: "Send from this label" }))).toBe(false)
	})

	test("a failed read of the pool notes says so, and Try again reads them", async () => {
		// The page asks a failed read once more after 1 s; fake time passes that wait instead of real time.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		let down = true
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							notes: () => {
								reads++
								return down ? Promise.reject(new Error("rpc down")) : session.notes()
							},
						}
					},
				},
			}),
		})
		await clickSignIn(app.user)
		await waitFor(() => expect(reads).toBe(1))
		await act(async () => {})
		await act(() => vi.advanceTimersByTimeAsync(1_000))
		await screen.findByText("We could not read your pool notes")
		expect(reads).toBe(2)
		down = false
		await app.user.click(screen.getByRole("button", { name: "Try again" }))
		await waitFor(() => noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
		expect(screen.queryByText("We could not read your pool notes")).toBeNull()
	})

	test("a tab that comes back into view reads the pool notes again, and one going hidden does not", async () => {
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							notes: () => {
								reads++
								return session.notes()
							},
						}
					},
				},
			}),
		})
		await signIn(app.user)
		await waitFor(() => noteRow(0x1001n))
		const before = reads
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
		onTestFinished(() => visibility.mockRestore())
		act(() => void document.dispatchEvent(new Event("visibilitychange", { bubbles: true })))
		await act(() => new Promise((r) => setTimeout(r, 20)))
		expect(reads).toBe(before)
		visibility.mockReturnValue("visible")
		act(() => void document.dispatchEvent(new Event("visibilitychange", { bubbles: true })))
		await waitFor(() => expect(reads).toBeGreaterThan(before))
	})

	// Fails if the signer's verdict leaves Bridge to Aztec open, main or per note, if the page re-checks while it is
	// hidden or signed out, or if the re-check does not pick up again, and reopen both, once it is shown and signed in.
	test("a signer that does not answer closes every Bridge to Aztec, and the page re-checks only while shown and signed in", async () => {
		const app = renderApp({ build: { signer: true } })
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		await connectAztec(app.user)
		act(() => app.control.selectL1Account("sender"))
		app.control.failSigner("SIGNER_UNREACHABLE")
		await app.user.click(await waitFor(() => noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" })))
		await screen.findByTestId("signer-stop")
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		const REASON = "This page could not reach the bridge's enclave signer, or finish checking it in time."
		const buttons = () => [
			within(screen.getByTestId("bridge-main")).getByRole("button", { name: "Bridge to Aztec" }),
			noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }),
		]
		await waitFor(() => expect(buttons().map(reasonOf)).toEqual([REASON, REASON]))
		within(screen.getByTestId("pool-panel")).getByTestId("signer-stop")
		app.control.failSigner(null)
		const quiet = async (blocks: number) => {
			act(() => app.control.advance(blocks))
			await act(() => new Promise((r) => setTimeout(r, 20)))
		}
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
		onTestFinished(() => visibility.mockRestore())
		act(() => void document.dispatchEvent(new Event("visibilitychange")))
		await quiet(30)
		visibility.mockReturnValue("visible")
		act(() => void document.dispatchEvent(new Event("visibilitychange")))
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		await quiet(30)
		act(() => app.control.selectL1Account("owner"))
		await signIn(app.user)
		screen.getByTestId("signer-stop")
		await quiet(2)
		screen.getByTestId("signer-stop")
		act(() => app.control.advance(1))
		await waitFor(() => expect(screen.queryByTestId("signer-stop")).toBeNull())
		await waitFor(() => expect(buttons().map(isDisabled)).toEqual([false, false]))
	})

	// Fails if the signer's verdict leaves Leave to Ethereum open, which only the enclave signer's S1 lets out, or keeps it
	// closed once a check passes.
	test("the signer's verdict closes Leave to Ethereum with its reason, and a passing check reopens it", async () => {
		const app = renderApp({ build: { signer: true } })
		await connectAztec(app.user)
		const leave = () => labelRow(LABELS.active).getByRole("button", { name: /Leave to Ethereum/ })
		await waitFor(() => expect(isDisabled(leave())).toBe(false))
		app.control.failSigner("SIGNER_UNTRUSTED")
		await act(async () => app.source.signer?.check())
		await waitFor(() =>
			expect(reasonOf(leave())).toBe("The bridge's enclave signer runs code, a build or a key this app does not trust."),
		)
		app.control.failSigner(null)
		await act(async () => app.source.signer?.check())
		await waitFor(() => expect(isDisabled(leave())).toBe(false))
	})

	// Fails if, signed out of the pool, where the page re-checks the signer only by hand, a standing verdict closes Leave to
	// Ethereum on Balances with no stop there and no Check again, or if that Check again does not run the check.
	test("signed out, a standing verdict shows the signer's stop beside the closed ragequit, and its Check again runs the check", async () => {
		const app = renderApp({ build: { signer: true } })
		await connectAztec(app.user)
		const leave = () => labelRow(LABELS.active).getByRole("button", { name: /Leave to Ethereum/ })
		await waitFor(() => expect(isDisabled(leave())).toBe(false))
		app.control.failSigner("SIGNER_UNREACHABLE")
		await act(async () => app.source.signer?.check())
		await waitFor(() => expect(isDisabled(leave())).toBe(true))
		const stop = within(within(screen.getByTestId("connect-panel")).getByTestId("signer-stop"))
		stop.getByText(/Use Check again to check it once more\./)
		app.control.failSigner(null)
		const check = vi.spyOn(app.source.signer as NonNullable<typeof app.source.signer>, "check")
		await app.user.click(stop.getByRole("button", { name: "Check again" }))
		expect(check).toHaveBeenCalledOnce()
		await waitFor(() => expect(isDisabled(leave())).toBe(false))
		expect(screen.queryByTestId("signer-stop")).toBeNull()
	})

	test.each([
		["no Aztec wallet", false, messageOf("AZTEC_NOT_CONNECTED")],
		["a bridge in progress", true, "Finish the bridge in progress first."],
	] as const)("a note's Bridge stays closed with %s", async (_branch, opened, reason) => {
		const app = renderApp()
		await signIn(app.user)
		if (opened) {
			await connectAztec(app.user)
			app.control.hangNext("preflight")
			await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
			await waitFor(() => expect(screen.getByTestId("bridge-form").dataset.phase).toBe("preflight"))
			await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		}
		const bridge = await waitFor(() => noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
		expect(isDisabled(bridge)).toBe(true)
		expect(reasonOf(bridge)).toBe(reason)
	})

	test("a list never posted says it waits for its first post, and each label reads No allow list yet", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				allowList: {
					...s.allowList,
					current: async () => {
						const v = await s.allowList.current()
						return { ...v, record: withRoot({ ...v.record, poolRoot: 0n, sequence: 0n }) }
					},
				},
			}),
		})
		await connectAztec(app.user)
		expect(await allowLine("No allow list posted yet")).toBe("No allow list posted yet wait for its first post")
		await waitFor(() => labelRow(LABELS.active).getByText("No allow list yet"))
	})

	test("an allow list that cannot be read says so once the page's retry fails too", async () => {
		// The page asks a failed read once more after 1 s; fake time passes that wait instead of real time.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				allowList: {
					...s.allowList,
					current: () => {
						reads++
						return Promise.reject(new Error("node down"))
					},
				},
			}),
		})
		await connectAztec(app.user)
		await waitFor(() => expect(reads).toBe(1))
		await act(async () => {})
		await act(() => vi.advanceTimersByTimeAsync(1_000))
		expect(await allowLine("Allow list unreadable")).toBe("Allow list unreadable refresh to try again")
		expect(reads).toBe(2)
	})
})
