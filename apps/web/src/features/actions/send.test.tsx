// @vitest-environment jsdom
import { onlineManager } from "@tanstack/react-query"
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { AspRecordRefused } from "../../data/adapters/screened-record"
import { AllowListError, NothingSent, pageMessageOf, ProviderError } from "../../data/errors"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { LIST_WAIT_COPY, STAGE_COPY } from "../../data/pending"
import type { IntentHooks, Sent } from "../../data/ports"
import type { DataSource } from "../../data/source"
import type { AztecAddress } from "../../data/stack-types"
import { connectAztec, FIXTURE_PAGE, labelRow, renderApp, seededStore } from "../../test-utils/app"
import { OFFLINE, shortHex } from "../../ui"
import { COUNT_SEEN, FIRST_SEND, LINKED_LABELS, REPEAT_SEND_LINE, SPEND_WINDOW_LINE } from "./shared"

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

const OTHER = `0x${"2d".repeat(32)}` as AztecAddress
const EXTRA = [0x1001n, 0x1002n, 0x1003n, 0x1004n, 0x1005n, 0x1006n] as const
const usdc = (n: number) => BigInt(Math.round(n * 1e6))
const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled

/** The seed (Enabled 40 in 2 notes, Not enabled yet 6; its shield's 12.5 is a public note, which no Send reads) and more Enabled labels, each from its notes: `EXTRA`, then from 0x1101. */
const withLabels = (notes: readonly (readonly number[])[]) =>
	seededStore((s) => {
		notes.forEach((values, i) => {
			const label = EXTRA[i] ?? 0x1101n + BigInt(i)
			for (const v of values) s.aztecNotes.push({ owner: ACCOUNTS.aztec, label, value: usdc(v) })
			s.allowList.pool.push(label)
		})
	})

/** 10 USDC in 8 notes: a label that spends them weighs 10 of a transaction's nullifiers. */
const EIGHT = Array.from({ length: 8 }, () => 1.25)
/**
 * Six labels of `EIGHT` after the seed's 40: the first transaction carries the 40 and five of them (90), the next
 * the sixth.
 */
const twoTxs = () => withLabels(Array.from({ length: 6 }, () => EIGHT))

type Send = (on: IntentHooks) => Promise<Sent>
type Entry = "transferPrivate" | "transferBatch"

/**
 * Each transaction the dialog sends, by its labels and the token entry it goes through, through `step` (the
 * fixture's own send unless it says otherwise).
 */
function txs(step: (n: number, send: Send, on: IntentHooks) => Promise<Sent> = (_, send, on) => send(on)) {
	const calls: bigint[][] = []
	const entries: Entry[] = []
	const to: AztecAddress[] = []
	const hashes: string[] = []
	const through = async (entry: Entry, labels: bigint[], recipient: AztecAddress, send: Send, on: IntentHooks) => {
		calls.push(labels)
		entries.push(entry)
		to.push(recipient)
		const sent = await step(calls.length, send, on)
		if (sent.txHash) hashes.push(sent.txHash)
		return sent
	}
	const patch = (s: DataSource): DataSource => ({
		...s,
		aztec: {
			...s.aztec,
			transferPrivate: (from, a, on) => through("transferPrivate", [a.label], a.to, (o) => s.aztec.transferPrivate(from, a, o), on),
			transferBatch: (from, a, on) =>
				through(
					"transferBatch",
					a.sends.map((x) => x.label),
					a.to,
					(o) => s.aztec.transferBatch(from, a, o),
					on,
				),
		},
	})
	return { calls, entries, to, hashes, patch }
}

/** Holds the reads passed `through` it while held, until `release`; `busy` counts those not yet returned. */
function holder() {
	let on = false
	const waiting: (() => void)[] = []
	const h = {
		busy: 0,
		async through<T>(read: () => Promise<T>): Promise<T> {
			h.busy++
			try {
				if (on) await new Promise<void>((r) => waiting.push(r))
				return await read()
			} finally {
				h.busy--
			}
		},
		hold: () => {
			on = true
		},
		release: () => {
			on = false
			for (const r of waiting.splice(0)) r()
		},
	}
	return h
}

/** Holds the notes reads made while held. */
function heldNotes() {
	const h = holder()
	const patch = (s: DataSource): DataSource => ({
		...s,
		aztec: { ...s.aztec, notesByLabel: (...a) => h.through(() => s.aztec.notesByLabel(...a)) },
	})
	return Object.assign(h, { patch })
}

/** Lets returned reads reach the page: TanStack hands answers over in a zero-delay task, and the second hop runs after any queued by then. */
const applied = () =>
	act(async () => {
		await new Promise((r) => setTimeout(r, 0))
		await new Promise((r) => setTimeout(r, 0))
	})

async function openSend(app: ReturnType<typeof renderApp>) {
	await connectAztec(app.user)
	await screen.findAllByTestId("label-row")
	await app.user.click(screen.getByRole("button", { name: "Send" }))
	return within(await screen.findByTestId("action-dialog"))
}

/** Waits for the dialog to end in `state`: the progress callout is a status too, so a role alone could match it. */
const ended = (state: string) => waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe(state))

async function fill(app: ReturnType<typeof renderApp>, dialog: ReturnType<typeof within>, amount: string) {
	await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
	await app.user.type(await dialog.findByLabelText(/Amount/), amount)
}

describe("the Send dialog", () => {
	test("waits on a skeleton until every label is read, with the rows under Notes, open", async () => {
		const notes = heldNotes()
		const app = renderApp({ patch: notes.patch })
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		expect((screen.getByTestId("notes") as HTMLDetailsElement).open).toBe(true)
		notes.hold()
		await app.user.click(screen.getByRole("button", { name: "Send" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		const loading = dialog.getByTestId("loading")
		within(loading).getByText("Reading your labels…")
		expect(loading.querySelectorAll("li span").length, "the placeholder row is drawn").toBeGreaterThan(0)
		expect(dialog.queryByLabelText(/Amount/)).toBeNull()
		expect(disabled(dialog.getByRole("button", { name: "Reading your labels" }))).toBe(true)
		await act(async () => notes.release())
		await dialog.findByLabelText(/Amount/)
		expect(dialog.queryByTestId("loading")).toBeNull()
	})

	test("leaves out a label whose notes read lists none, saying so rather than blaming the note cap", async () => {
		const app = renderApp({
			store: withLabels([[10]]),
			patch: (s) => ({
				...s,
				aztec: { ...s.aztec, notesByLabel: async (o, l) => (l === EXTRA[0] ? [] : s.aztec.notesByLabel(o, l)) },
			}),
		})
		const dialog = await openSend(app)
		await dialog.findByText("Up to 40 USDC.")
		const room = within(dialog.getByTestId("send-room"))
		expect(room.getAllByTestId("left-out").map((r) => r.lastElementChild?.textContent)).toContain("10 USDC: No spendable notes read")
		expect(room.queryByText(/8 largest notes/)).toBeNull()
	})

	test("leads with approvals and time, says which labels it leaves out and why, why the max is below the total, and when one transaction links labels", async () => {
		const app = renderApp({ store: withLabels([...Array.from({ length: 5 }, () => EIGHT), [2, 1, 1, 1, 1, 1, 1, 1, 1]]) })
		const dialog = await openSend(app)
		// 40 + 5 × 10, and the last label's 8 largest notes: 9 of its 10.
		await dialog.findByText("Up to 99 USDC.")
		const room = within(dialog.getByTestId("send-room"))
		room.getByText("A label pays at most its 8 largest notes in one send.")
		// The seed's shield, a public note, is no label a Send can take or leave out.
		expect(room.getAllByTestId("left-out").map((r) => r.lastElementChild?.textContent)).toEqual(["6 USDC: Not enabled yet"])
		await fill(app, dialog, "99")
		const preview = within(dialog.getByTestId("send-preview"))
		preview.getByText("2 approvals in your wallet, about 3 min")
		expect(preview.getAllByTestId("send-preview-tx").map((t) => t.querySelectorAll("[data-label]").length)).toEqual([6, 1])
		preview.getByText(COUNT_SEEN)
		preview.getByText(LINKED_LABELS)
		expect([preview.queryByText(SPEND_WINDOW_LINE), preview.queryByText(REPEAT_SEND_LINE)]).toEqual([null, null])
		dialog.getByText(FIRST_SEND)
		await app.user.clear(dialog.getByLabelText(/Amount/))
		await app.user.type(dialog.getByLabelText(/Amount/), "40")
		const one = within(dialog.getByTestId("send-preview"))
		one.getByText("1 approval in your wallet, about 1 min")
		expect(one.queryByText(LINKED_LABELS)).toBeNull()
	})

	test("packs labels by the nullifier rule, and says when three transactions cap the max", async () => {
		// Seventeen labels can pay; three transactions carry the 40 and fifteen of the sixteen 8-note labels.
		const app = renderApp({ store: withLabels(Array.from({ length: 16 }, () => EIGHT)) })
		const dialog = await openSend(app)
		await dialog.findByText("Up to 190 USDC.")
		within(dialog.getByTestId("send-room")).getByText("Up to 190 USDC in one send (3 approvals); send again for the rest.")
	})

	test("runs one transaction after another, each with its own stage, and ends Sent with every hash", async () => {
		let release = () => {}
		const second = new Promise<void>((r) => (release = r))
		const b = txs(async (n, send, on) => {
			if (n === 2) await second
			return send(on)
		})
		const app = renderApp({ store: twoTxs(), patch: b.patch })
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(`2 of 2: ${STAGE_COPY.preparing.title}`)
		const steps = () => dialog.getAllByRole("listitem").filter((li) => li.dataset.status)
		expect(steps().map((li) => li.dataset.status)).toEqual(["done", "current"])
		expect(b.calls).toEqual([[LABELS.active, ...EXTRA.slice(0, 5)], [EXTRA[5]]])
		expect(b.entries).toEqual(["transferBatch", "transferPrivate"])
		expect(b.to).toEqual([OTHER, OTHER])
		await act(async () => release())
		await ended("done")
		within(dialog.getByRole("status")).getByText("Sent")
		const sent = dialog.getAllByTestId("sent-tx")
		expect(sent).toHaveLength(2)
		expect(sent.map((t, i) => within(t).queryByText(shortHex(b.hashes[i] ?? "")) !== null)).toEqual([true, true])
		expect(app.control.state().sent.aztec).toBe(2)
		await waitFor(() => labelRow(EXTRA[5]).getByText("5"))
	})

	test("sends a two-label transaction through the batch entry", async () => {
		const b = txs()
		const app = renderApp({ store: withLabels([[10]]), patch: b.patch })
		const dialog = await openSend(app)
		await fill(app, dialog, "45")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await ended("done")
		expect(b.calls.map((c) => c.length)).toEqual([2])
		expect(b.entries).toEqual(["transferBatch"])
	})

	test("a Stop clicked once the wallet holds a transaction, before the page shows it, stops nothing", async () => {
		const b = txs(async (n, send, on) => {
			if (n === 1) return send(on)
			const stop = await screen.findByRole("button", { name: "Stop" })
			return send({
				...on,
				handoff() {
					on.handoff()
					// The click runs before React renders the handoff, so the button still reads Stop.
					fireEvent.click(stop)
				},
			})
		})
		const app = renderApp({ store: twoTxs(), patch: b.patch })
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await ended("done")
		expect(app.control.state().sent.aztec).toBe(2)
		expect(dialog.queryByRole("button", { name: /Send the remaining/ })).toBeNull()
	})

	test("a step that waits for the page's next allow-list load says so, goes on once it ends, and a Stop ends the wait", async () => {
		let loaded = () => {}
		const signals: (AbortSignal | undefined)[] = []
		const b = txs(async (n, send, on) => {
			signals.push(on.signal)
			on.waiting?.(true)
			await new Promise<void>((go, stop) => {
				if (n === 1) loaded = go
				on.signal?.addEventListener("abort", () => stop(new AllowListError("LIST_CANCELLED")))
			})
			on.waiting?.(false)
			return send(on)
		})
		const app = renderApp({ store: twoTxs(), patch: b.patch })
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(`1 of 2: ${LIST_WAIT_COPY.title}`)
		await act(async () => loaded())
		await dialog.findByText(`2 of 2: ${LIST_WAIT_COPY.title}`)
		expect(app.control.state().sent.aztec).toBe(1)
		await app.user.click(dialog.getByRole("button", { name: "Stop" }))
		expect([signals.length, signals[1]?.aborted]).toEqual([2, true])
		await waitFor(() => expect(screen.queryByTestId("tx-status")).toBeNull())
		expect(app.control.state().sent.aztec).toBe(1)
	})

	test("a step that waits for the next allow-list load on a second try, after the wallet held its first, can be stopped", async () => {
		let signal: AbortSignal | undefined
		const b = txs(async (_, send, on) => {
			// The wallet held the first try, which nothing sent from; the second waits for the lists.
			on.handoff()
			signal = on.signal
			on.waiting?.(true)
			await new Promise((_, stop) =>
				on.signal?.addEventListener("abort", () => stop(new NothingSent(new AllowListError("LIST_CANCELLED")))),
			)
			return send(on)
		})
		const app = renderApp({ store: twoTxs(), patch: b.patch })
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(`1 of 2: ${LIST_WAIT_COPY.title}`)
		await app.user.click(dialog.getByRole("button", { name: "Stop" }))
		expect(signal?.aborted).toBe(true)
		await waitFor(() => expect(screen.queryByTestId("tx-status")).toBeNull())
		expect(app.control.state().sent.aztec).toBe(0)
	})

	test("a Stop before the wallet is asked for the first transaction brings the form back, filled in, and sends nothing", async () => {
		let release = () => {}
		const held = new Promise<void>((r) => (release = r))
		const b = txs(async (_, send, on) => {
			await held
			return send(on)
		})
		const app = renderApp({ store: twoTxs(), patch: b.patch })
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await app.user.click(await dialog.findByRole("button", { name: "Stop" }))
		expect((dialog.getByLabelText(/Amount/) as HTMLInputElement).value).toBe("95")
		await act(async () => release())
		await waitFor(() => expect(screen.queryByTestId("tx-status")).toBeNull())
		expect(app.control.state().sent.aztec).toBe(0)
		expect(dialog.queryByRole("alert")).toBeNull()
	})

	test("a balance read that fails under the dialog says so, with no skeleton, and Try again reads it", async () => {
		// Only intervals are faked, and they still advance with real time, so the wallet, the dialog and waitFor run as usual.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		let fail = false
		const app = renderApp({
			poll: 6_000,
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: async (o) => {
						if (fail) throw new Error("the wallet did not answer")
						return s.aztec.balancesByLabel(o)
					},
				},
			}),
		})
		const dialog = await openSend(app)
		await dialog.findByLabelText(/Amount/)
		fail = true
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		// The page retries a failed read once, a second later.
		within(await dialog.findByRole("alert", {}, { timeout: 3_000 })).getByText("We could not read your private balances.")
		expect(dialog.queryByTestId("loading")).toBeNull()
		expect(disabled(dialog.getByRole("button", { name: "Send" }))).toBe(true)
		fail = false
		await app.user.click(dialog.getByRole("button", { name: "Try again" }))
		await dialog.findByLabelText(/Amount/)
	})

	test("closing the dialog while the wallet holds a transaction sends none after it", async () => {
		let release = () => {}
		const held = new Promise<void>((r) => (release = r))
		const b = txs(async (_, send, on) =>
			send({
				...on,
				handoff() {
					on.handoff()
					void held
				},
			}).then(async (sent) => {
				await held
				return sent
			}),
		)
		const app = renderApp({ store: twoTxs(), patch: b.patch })
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(`1 of 2: ${STAGE_COPY.sent.title}`)
		await app.user.click(dialog.getByRole("button", { name: "Close" }))
		await act(async () => release())
		await waitFor(() => expect(screen.queryByTestId("tx-status")).toBeNull())
		expect(b.calls).toHaveLength(1)
		expect(app.control.state().sent.aztec).toBe(1)
	})

	test("stops after a landed transaction whose balances were not read in time, and offers the rest only after a Refresh reads them", async () => {
		let hang = false
		const reads: (() => void)[] = []
		const app = renderApp({
			store: twoTxs(),
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: async (owner) => {
						if (hang) await new Promise<void>((r) => reads.push(r))
						return s.aztec.balancesByLabel(owner)
					},
					transferBatch: async (...a) => {
						const sent = await s.aztec.transferBatch(...a)
						hang = true
						return sent
					},
				},
			}),
		})
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(`1 of 2: ${STAGE_COPY.included.title}`)
		// The page waits 30 s of chain time for the read; three Ethereum blocks pass it.
		await act(async () => app.control.advance(3))
		await ended("paused")
		within(dialog.getByRole("status")).getByText("Paused")
		expect(app.control.state().sent.aztec).toBe(1)
		const rest = () => dialog.getByRole("button", { name: "Send the remaining 5 USDC" })
		expect(disabled(rest())).toBe(true)
		act(() => onlineManager.setOnline(false))
		await app.user.click(dialog.getByRole("button", { name: "Refresh" }))
		await act(async () => {})
		expect(disabled(rest()), "offline, the Refresh reads nothing").toBe(true)
		act(() => onlineManager.setOnline(true))
		await act(async () => {})
		expect(disabled(rest()), "the read Refresh asked for has not landed").toBe(true)
		hang = false
		await act(async () => {
			for (const r of reads.splice(0)) r()
		})
		await waitFor(() => expect(disabled(rest())).toBe(false))
	})

	// A private send has no public step, so a reverted answer for one may still land too.
	test.each(["unconfirmed", "reverted"] as const)(
		"offers nothing more after a transaction answered %s, and keeps the landed one's hash",
		async (status) => {
			const unsure = `0x${"5e".repeat(32)}` as const
			const b = txs(async (n, send, on) => {
				if (n === 1) return send(on)
				on.handoff()
				return status === "reverted" ? { txHash: unsure, status, block: 1 } : { txHash: unsure, status }
			})
			const app = renderApp({ store: twoTxs(), patch: b.patch })
			const dialog = await openSend(app)
			await fill(app, dialog, "95")
			await app.user.click(dialog.getByRole("button", { name: "Send" }))
			const alert = within(await dialog.findByRole("alert"))
			alert.getByText("Not confirmed")
			alert.getByText(`Transaction 2 of 2, 5 USDC: ${pageMessageOf("TX_UNCONFIRMED", FIXTURE_PAGE)}`)
			alert.getByText(`Transaction ${shortHex(unsure)}`)
			dialog.getByText("90 USDC of 95 USDC went out in 1 of 2 transactions.")
			within(dialog.getByTestId("sent-tx")).getByText(shortHex(b.hashes[0] as string))
			expect(dialog.queryByRole("button", { name: /Send the remaining/ })).toBeNull()
		},
	)

	test.each([
		["the wallet declines the second transaction", "decline", "Transaction 2: The wallet declined; nothing was sent."],
		["the user stops it before it is submitted", "stop", "You stopped it before it was submitted."],
	] as const)("after %s, says what went out and offers the rest, filled in and planned again", async (_, how, why) => {
		const stop = how === "stop"
		let release = () => {}
		const held = new Promise<void>((r) => (release = r))
		const b = txs(async (n, send, on) => {
			if (n === 1) return send(on)
			if (stop) {
				await held
				return send(on)
			}
			on.handoff()
			throw new ProviderError(4001, "User rejected the request.")
		})
		const notes = heldNotes()
		const app = renderApp({ store: twoTxs(), patch: (s) => b.patch(notes.patch(s)) })
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		if (stop) {
			await dialog.findByText(`2 of 2: ${STAGE_COPY.preparing.title}`)
			await app.user.click(dialog.getByRole("button", { name: "Stop" }))
		}
		const alert = within(await dialog.findByRole("alert"))
		alert.getByText("Partly sent")
		alert.getByText("90 USDC of 95 USDC went out in 1 of 2 transactions. The rest was not sent.")
		alert.getByText(why)
		within(dialog.getByTestId("sent-tx")).getByText(shortHex(b.hashes[0] as string))
		await act(async () => release())
		act(() => onlineManager.setOnline(false))
		await app.user.click(dialog.getByRole("button", { name: "Send the remaining 5 USDC" }))
		await act(async () => {})
		within(dialog.getByTestId("loading")).getByText(OFFLINE)
		expect(dialog.queryByTestId("send-preview"), "offline, nothing is read again, so nothing is planned").toBeNull()
		notes.hold()
		act(() => onlineManager.setOnline(true))
		await dialog.findByText("Reading your labels again…")
		await waitFor(() => expect(notes.busy).toBeGreaterThan(0))
		await applied()
		dialog.getByText("Reading your labels again…")
		expect(dialog.queryByTestId("send-preview"), "nothing is planned before the notes read after the click").toBeNull()
		await act(async () => notes.release())
		expect(((await dialog.findByLabelText(/Amount/)) as HTMLInputElement).value).toBe("5")
		expect((dialog.getByLabelText("Recipient on Aztec") as HTMLInputElement).value).toBe(OTHER)
		await waitFor(() => within(dialog.getByTestId("send-preview")).getByText("1 approval in your wallet, about 1 min"))
		expect(app.control.state().sent.aztec, "nothing reached the wallet after the stop").toBe(1)
	})

	// Fails if a step's end or the rest reads the posted lists or checks a label again: the allow list's reads keep the
	// page's poll, as for the first send, so none of them follows when a step ended.
	test("plans the rest under the lists as last read, reading no list and checking no label from the send on", async () => {
		let reads = 0
		const b = txs(async (n, send, on) => {
			if (n === 1) return send(on)
			on.handoff()
			throw new ProviderError(4001, "User rejected the request.")
		})
		const app = renderApp({
			store: twoTxs(),
			patch: (s) =>
				b.patch({
					...s,
					allowList: {
						...s.allowList,
						current: async () => {
							reads++
							return s.allowList.current()
						},
						check: async (...a) => {
							reads++
							return s.allowList.check(...a)
						},
					},
				}),
		})
		const dialog = await openSend(app)
		await fill(app, dialog, "95")
		await applied()
		const before = reads
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await ended("partial")
		await applied()
		expect(reads, "a step's end reads no list and checks no label").toBe(before)
		await app.user.click(dialog.getByRole("button", { name: "Send the remaining 5 USDC" }))
		await waitFor(() => within(dialog.getByTestId("send-preview")).getByText("1 approval in your wallet, about 1 min"))
		expect(reads, "the rest reads no list and checks no label").toBe(before)
	})
})

describe("the Send dialog where the wallet seals each transaction", () => {
	// Fails if a build whose wallet seals the send plans one label per transaction where one transaction takes several,
	// if the review hides how many transactions it takes or what each sends, if a step that stops is retried by itself or
	// lets a later one go out, if the end hides what went out (amount and hash) or the record's age and limit, or if a
	// step runs outside the hold the Confirm took on the form.
	test("packs labels as a send's plan does, states its window, and a stop at step 2 of 2 says what went out and offers only the rest", async () => {
		let holding = true
		const attempt = vi.fn(() => () => holding)
		const sendSeed = { forget: vi.fn(), attempt }
		const b = txs(async (n, send, on) => {
			if (n === 2) throw new AspRecordRefused("ASP_RECORD_STALE", { ageMin: 16, limitMin: 15 })
			return send(on)
		})
		const lives: unknown[] = []
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, claimS1: true },
			store: twoTxs(),
			patch: (s) => {
				const patched = b.patch({ ...s, sendSeed })
				const { transferPrivate, transferBatch } = patched.aztec
				return {
					...patched,
					aztec: {
						...patched.aztec,
						transferPrivate: (from, a, on) => {
							lives.push(on.live)
							return transferPrivate(from, a, on)
						},
						transferBatch: (from, a, on) => {
							lives.push(on.live)
							return transferBatch(from, a, on)
						},
					},
				}
			},
		})
		const dialog = await openSend(app)
		await fill(app, dialog, "100")
		expect(sendSeed.forget).toHaveBeenCalled()
		const preview = within(await dialog.findByTestId("send-preview"))
		preview.getByText(/^2 approvals in your wallet/)
		preview.getByText(LINKED_LABELS)
		preview.getByText(SPEND_WINDOW_LINE)
		preview.getByText(REPEAT_SEND_LINE)
		expect(preview.getAllByTestId("send-preview-tx").map((t) => t.textContent)).toEqual([
			expect.stringMatching(/^Transaction 1.*40 USDC(.*10 USDC){5}$/),
			expect.stringMatching(/^Transaction 2.*10 USDC$/),
		])
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await ended("partial")
		expect(b.calls).toEqual([[LABELS.active, ...EXTRA.slice(0, 5)], [EXTRA[5]]])
		expect(b.entries).toEqual(["transferBatch", "transferPrivate"])
		expect(attempt).toHaveBeenCalledTimes(1)
		// Both steps read the one hold the Confirm took: dropped, it ends either.
		const read = () => lives.map((l) => (l as () => boolean)())
		expect(read()).toEqual([true, true])
		holding = false
		expect(read()).toEqual([false, false])
		const alert = within(dialog.getByRole("alert"))
		alert.getByText("90 USDC of 100 USDC went out in 1 of 2 transactions. The rest was not sent.")
		alert.getByText(
			/^Transaction 2: The signed allow list the server sent is 16 min old, and a private send or withdrawal takes one up to 15 min old\./,
		)
		within(dialog.getByTestId("sent-tx")).getByText(shortHex(b.hashes[0] as string))
		dialog.getByRole("button", { name: "Send the remaining 10 USDC" })
		expect(app.control.state().sent.aztec).toBe(1)
	})

	// Fails if a step refused for leaving its label out keeps that label in the rest's plan until the lists' next poll, or
	// if the page then checks labels under the lists from before the refusal: the refusal read the lists posted now.
	test("a step refused as left out drops its label from the rest, checking nothing under the earlier lists", async () => {
		let moved = false
		let earlier = 0
		const b = txs(async (n, send, on) => {
			if (n !== 2) return send(on)
			moved = true
			throw new AspRecordRefused("ASP_LABEL_UNLISTED")
		})
		// Two transactions, as `twoTxs`, and a label of one note the plan reaches only once the second's label is out.
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, claimS1: true },
			store: withLabels([...Array.from({ length: 6 }, () => EIGHT), [10]]),
			patch: (s) =>
				b.patch({
					...s,
					allowList: {
						...s.allowList,
						current: async () => {
							const v = await s.allowList.current()
							return moved ? { ...v, record: { ...v.record, poolRoot: v.record.poolRoot + 1n } } : v
						},
						check: async (view, label) => {
							const posted = (await s.allowList.current()).record
							if (!moved || view.record.poolRoot === posted.poolRoot) {
								if (moved) earlier++
								return s.allowList.check(view, label)
							}
							return label === EXTRA[5] ? { state: "ABSENT" } : s.allowList.check({ ...view, record: posted }, label)
						},
					},
				}),
		})
		const dialog = await openSend(app)
		await fill(app, dialog, "100")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await ended("partial")
		expect(b.calls[1]).toEqual([EXTRA[5]])
		await applied()
		await app.user.click(dialog.getByRole("button", { name: "Send the remaining 10 USDC" }))
		const room = within(await dialog.findByTestId("send-room"))
		await waitFor(() =>
			expect(room.getAllByTestId("left-out").map((r) => r.lastElementChild?.textContent)).toContainEqual(
				expect.stringMatching(/^10 USDC: /),
			),
		)
		expect(earlier, "no label is checked under the lists from before the refusal").toBe(0)
	})

	// Fails if a Stop while the sealed send is prepared leaves the attempt live: the wallet would still be asked to seal it
	// and the enclave to sign it, spending one of the enclave's few signatures for these notes on a send the user stopped.
	test("a Stop while the send is prepared ends the attempt the wallet's seal and the enclave's signing check", async () => {
		let live: (() => boolean) | undefined
		let release = () => {}
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, claimS1: true },
			store: withLabels([[10]]),
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					transferPrivate: async (from, a, on) => {
						live = on.live
						await new Promise<void>((r) => {
							release = r
						})
						return s.aztec.transferPrivate(from, a, on)
					},
				},
			}),
		})
		const dialog = await openSend(app)
		await fill(app, dialog, "5")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await waitFor(() => expect(live?.()).toBe(true))
		await app.user.click(await dialog.findByRole("button", { name: "Stop" }))
		expect(live?.()).toBe(false)
		release()
		await applied()
		expect(app.control.state().sent.aztec).toBe(0)
	})
})
