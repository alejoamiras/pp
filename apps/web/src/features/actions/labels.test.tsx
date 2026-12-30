// @vitest-environment jsdom
import { onlineManager } from "@tanstack/react-query"
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import type { Address, Hex } from "viem"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { AllowListError, pageMessageOf, ProviderError } from "../../data/errors"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import type { AztecSendHooks, Sent } from "../../data/ports"
import type { DataSource } from "../../data/source"
import { connectAztec, FIXTURE_PAGE, labelRow, receiptsReading, renderApp, seededStore } from "../../test-utils/app"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { shortHex } from "../../ui"
import { PRIVATE_PUBLIC } from "./ExitDialogs"

afterEach(() => {
	cleanup()
	onlineManager.setOnline(true)
})

const EXTRA = [0x1001n, 0x1002n, 0x1003n, 0x1004n, 0x1005n, 0x1006n, 0x1007n, 0x1008n] as const
const PAYEE = ACCOUNTS.sender
const usdc = (n: number) => BigInt(Math.round(n * 1e6))
const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled

/** The seed (Enabled 40 in 2 notes, Not enabled yet 6) and more Enabled labels, one note each, as `EXTRA`. */
const withLabels = (values: readonly number[]) =>
	seededStore((s) => {
		values.forEach((v, i) => {
			const label = EXTRA[i] as bigint
			s.aztecNotes.push({ owner: ACCOUNTS.aztec, label, value: usdc(v) })
			s.allowList.pool.push(label)
		})
	})

type Batch = (on: AztecSendHooks) => Promise<Sent>

/** Each transaction of a spend across labels, by its labels, through `step` (the fixture's own send unless it says otherwise). */
function batches(step: (n: number, send: Batch, on: AztecSendHooks) => Promise<Sent> = (_, send, on) => send(on)) {
	const calls: bigint[][] = []
	const payees: Address[] = []
	/** Each exit transaction's parts, as the port received them. */
	const parts: [bigint, bigint][][] = []
	const through = (labels: bigint[], send: Batch, on: AztecSendHooks) => {
		calls.push(labels)
		return step(calls.length, send, on)
	}
	const patch = (s: DataSource): DataSource => ({
		...s,
		aztec: {
			...s.aztec,
			exitPrivateBatch: (from, a, on) => {
				payees.push(a.payee)
				parts.push(a.sends.map((x) => [x.label, x.amount]))
				return through(
					a.sends.map((x) => x.label),
					(o) => s.aztec.exitPrivateBatch(from, a, { live: on.live, ...o }),
					on,
				)
			},
			unshieldBatch: (from, a, on) =>
				through(
					a.sends.map((x) => x.label),
					(o) => s.aztec.unshieldBatch(from, a, o),
					on,
				),
		},
	})
	return { calls, payees, parts, patch }
}

async function open(app: ReturnType<typeof renderApp>, name: "Unshield" | "Withdraw to Ethereum") {
	await connectAztec(app.user)
	await screen.findAllByTestId("label-row")
	await app.user.click(within(screen.getByTestId("labels-actions")).getByRole("button", { name }))
	return within(await screen.findByTestId("action-dialog"))
}

const ended = (state: string) => waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe(state))

const previewLabels = (dialog: ReturnType<typeof within>) =>
	dialog
		.getAllByTestId("send-preview-tx")
		.map((t: HTMLElement) => [...t.querySelectorAll<HTMLElement>("[data-label]")].map((c) => BigInt(c.dataset.label ?? "")))

async function review(app: ReturnType<typeof renderApp>, dialog: ReturnType<typeof within>, amount: string) {
	await app.user.type(await dialog.findByLabelText(/Amount/), amount)
	await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
	await app.user.type(dialog.getByLabelText("Payee on Ethereum"), PAYEE)
	await app.user.click(await dialog.findByRole("button", { name: "Review" }))
	return within(await dialog.findByTestId("exit-review"))
}

describe("one amount from as many labels as it takes", () => {
	// One Enabled label more, whose check fails under the page: its row shows the failure and closes the spend.
	test.each(["Unshield", "Withdraw to Ethereum"] as const)(
		"%s offers exactly the labels whose own row's button is open",
		async (name) => {
			const app = renderApp({
				store: withLabels([10, 5]),
				patch: (s) => ({
					...s,
					allowList: {
						...s.allowList,
						check: async (view, label) => {
							if (label === EXTRA[1]) throw new AllowListError("LIST_UNAVAILABLE")
							return s.allowList.check(view, label)
						},
					},
				}),
			})
			await connectAztec(app.user)
			const rows = await screen.findAllByTestId("label-row")
			await waitFor(() => expect(rows.every((r) => r.dataset.state !== "reading")).toBe(true))
			const open = rows.filter((r) => !disabled(within(r).getByRole("button", { name }))).map((r) => BigInt(r.dataset.label ?? ""))
			expect(open.sort()).toEqual([LABELS.active, EXTRA[0]].sort())
			await app.user.click(within(screen.getByTestId("labels-actions")).getByRole("button", { name }))
			const dialog = within(await screen.findByTestId("action-dialog"))
			await app.user.click(await dialog.findByRole("button", { name: "All" }))
			expect(previewLabels(dialog).flat().sort()).toEqual(open.sort())
			const left = within(dialog.getByTestId("send-room")).getAllByTestId("left-out")
			expect(left.map((l) => BigInt(l.querySelector<HTMLElement>("[data-label]")?.dataset.label ?? "")).sort()).toEqual(
				rows
					.map((r) => BigInt(r.dataset.label ?? ""))
					.filter((l) => !open.includes(l))
					.sort(),
			)
		},
	)

	test("Withdraw to Ethereum reviews one ticket for each pair of labels, four labels to an approval, and sends each transaction to the payee", async () => {
		const b = batches()
		const app = renderApp({ store: withLabels([10, 10, 10, 10]), patch: b.patch })
		const dialog = await open(app, "Withdraw to Ethereum")
		// No time beside the approvals: none is measured for these calls.
		const r = await review(app, dialog, "75")
		expect(within(r.getByTestId("send-preview")).getByText(/approvals? in your wallet/).textContent).toBe("2 approvals in your wallet")
		expect(previewLabels(r)).toEqual([[LABELS.active, ...EXTRA.slice(0, 3)], [EXTRA[3]]])
		r.getByText("3, for 5 labels")
		expect(r.getByTestId("exit-public").textContent).toMatch(
			/^Public: 3 tickets to this payee, each with one label's amount or two labels' total\..* share a sender\.$/,
		)
		await app.user.click(r.getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("done")
		expect(b.calls).toEqual([[LABELS.active, ...EXTRA.slice(0, 3)], [EXTRA[3]]])
		expect(b.payees).toEqual([PAYEE, PAYEE])
		// Even shares across the series, not per transaction: the 10s hold less than 15 and pay all; the 40 pays 35.
		// The first transaction's two tickets, one for each pair's total, share its hash, one message each.
		const exits = app.control.state().exits.slice(-3)
		expect(exits.map((e) => [e.amount, e.messageIndexInTx])).toEqual([
			[String(usdc(35 + 10)), 0],
			[String(usdc(10 + 10)), 1],
			[String(usdc(10)), 0],
		])
		expect(new Set(exits.map((e) => e.l2TxHash)).size).toBe(2)
		expect(new Set(exits.slice(0, 2).map((e) => e.l2TxHash)).size).toBe(1)
	})

	// Fails if a build whose wallet seals the withdrawal packs more labels into a transaction than one seal takes, reviews
	// the series without the wait for Ethereum's finality, keeps a seed past an edit of the form, or sends a step under an
	// attempt that does not end when the hold the Confirm took is dropped.
	test("where the wallet seals it, Withdraw to Ethereum puts two labels in a transaction, and each step reads the Confirm's hold", async () => {
		let holding = true
		const exitSeed = { forget: vi.fn(), attempt: vi.fn(() => () => holding) }
		const lives: (() => boolean)[] = []
		const b = batches()
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, claimS1: true },
			store: withLabels([10, 10, 10]),
			patch: (s) => {
				const patched = b.patch({ ...s, exitSeed })
				return {
					...patched,
					aztec: {
						...patched.aztec,
						exitPrivateBatch: (from, a, on) => {
							lives.push(on.live)
							return patched.aztec.exitPrivateBatch(from, a, on)
						},
					},
				}
			},
		})
		const dialog = await open(app, "Withdraw to Ethereum")
		const forgets = () => exitSeed.forget.mock.calls.length
		const mounted = forgets()
		await app.user.type(await dialog.findByLabelText(/Amount/), "60")
		expect(forgets()).toBe(mounted + 2)
		await app.user.click(dialog.getByLabelText("Payee on Ethereum"))
		await app.user.paste(PAYEE)
		expect(forgets()).toBe(mounted + 3)
		await app.user.click(await dialog.findByRole("button", { name: "Review" }))
		const r = within(await dialog.findByTestId("exit-review"))
		// Three labels pay 60, which one unsealed transaction would take whole.
		expect(previewLabels(r).map((tx: bigint[]) => tx.length)).toEqual([2, 1])
		expect(r.getByTestId("exit-sealed-notes").textContent).toMatch(/collect each ticket on Ethereum .* finalized that proof\.$/)
		await app.user.click(r.getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("done")
		dialog.getByText(/^The exit is on Aztec.* once its epoch is proven and Ethereum has finalized that proof\.$/)
		expect(b.calls).toEqual(previewLabels(r))
		expect(exitSeed.attempt).toHaveBeenCalledTimes(1)
		expect(lives.map((l) => l())).toEqual([true, true])
		holding = false
		expect(lives.map((l) => l())).toEqual([false, false])
	})

	test("Unshield moves two labels to the public balance in one approval, an even share from each", async () => {
		const b = batches()
		const app = renderApp({ store: withLabels([30]), patch: b.patch })
		const dialog = await open(app, "Unshield")
		await app.user.type(await dialog.findByLabelText(/Amount/), "50")
		within(dialog.getByTestId("send-preview")).getByText("1 approval in your wallet")
		await app.user.click(dialog.getByRole("button", { name: "Unshield" }))
		await ended("done")
		expect(b.calls).toEqual([[LABELS.active, EXTRA[0]]])
		// 25 from each, so neither label is emptied.
		await waitFor(() => labelRow(LABELS.active).getByText("15"))
		labelRow(EXTRA[0]).getByText("5")
		expect(app.control.state().publicBalances.find((p) => p.owner === ACCOUNTS.aztec)?.amount).toBe(String(usdc(15 + 50)))
	})

	test("a withdrawal stopped after its first transaction says what went out, and its rest goes to the same payee from the label left", async () => {
		const b = batches(async (n, send, on) => {
			if (n !== 2) return send(on)
			on.handoff()
			throw new ProviderError(4001, "User rejected the request.")
		})
		const app = renderApp({ store: withLabels([10, 10, 10, 10]), patch: b.patch })
		const before = app.control.state().exits.length
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "80")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("partial")
		dialog.getByText("70 USDC of 80 USDC went out in 1 of 2 transactions. The rest was not sent.")
		await app.user.click(dialog.getByRole("button", { name: "Withdraw the remaining 10 USDC" }))
		await waitFor(() => expect((dialog.getByLabelText(/Amount/) as HTMLInputElement).value).toBe("10"))
		await app.user.click(await dialog.findByRole("button", { name: "Review" }))
		const rest = within(await dialog.findByTestId("exit-review"))
		rest.getByText(PAYEE)
		await app.user.click(rest.getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("done")
		expect(b.calls.slice(1)).toEqual([[EXTRA[3]], [EXTRA[3]]])
		expect(b.payees).toEqual([PAYEE, PAYEE, PAYEE])
		const amounts = app.control
			.state()
			.exits.slice(before)
			.map((e) => BigInt(e.amount))
		// Two pairs' tickets from the first transaction, then the rest's.
		expect([amounts.length, amounts.reduce((a, v) => a + v, 0n)]).toEqual([3, usdc(80)])
	})

	test("a withdrawal confirms what its review showed: a refetch under Review changes neither, and the send refuses the moved list before the wallet", async () => {
		// Only intervals are faked, and they still advance with real time, so the wallet, the dialog and waitFor run as usual.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		const b = batches()
		let low = false
		const app = renderApp({
			store: withLabels([10]),
			poll: 6_000,
			patch: (s) => {
				const p = b.patch(s)
				const balancesByLabel: typeof p.aztec.balancesByLabel = async (owner) => {
					const read = await p.aztec.balancesByLabel(owner)
					return low ? { ...read, rows: read.rows.map((r) => (r.label === EXTRA[0] ? { ...r, balance: usdc(1) } : r)) } : read
				}
				return { ...p, aztec: { ...p.aztec, balancesByLabel } }
			},
		})
		const dialog = await open(app, "Withdraw to Ethereum")
		const r = await review(app, dialog, "45")
		const sent = app.control.state().sent.aztec
		// The live plan can no longer pay 45: the second label reads 1, and the list is being reset.
		low = true
		act(() => app.control.resetAllowList())
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() => labelRow(EXTRA[0]).getByText("1"))
		expect(previewLabels(r)).toEqual([[LABELS.active, EXTRA[0]]])
		r.getByText("45 USDC")
		// Two labels in one transaction make one ticket of their total, as public as one label's.
		r.getByText("1, for 2 labels")
		expect(r.getByTestId("exit-public").textContent).toBe(PRIVATE_PUBLIC)
		await app.user.click(r.getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("failed")
		// Even shares of 45: the 10 holds less than its share and pays all of it.
		expect(b.parts).toEqual([
			[
				[LABELS.active, usdc(35)],
				[EXTRA[0], usdc(10)],
			],
		])
		expect(b.payees).toEqual([PAYEE])
		expect(app.control.state().sent.aztec).toBe(sent)
	})

	test("a step that reverts holds the rest until its block is final", async () => {
		let app: ReturnType<typeof renderApp> | undefined
		const b = batches(async (n, send, on) => {
			if (n === 2) app?.control.failNext("exitPrivate", "REVERTED")
			return send(on)
		})
		app = renderApp({ store: withLabels([10, 10, 10, 10]), patch: b.patch })
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "80")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("partial")
		const sent = app.control.state().sent.aztec
		await app.user.click(dialog.getByRole("button", { name: "Withdraw the remaining 10 USDC" }))
		await dialog.findByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE))
		expect(disabled(dialog.getByRole("button", { name: "Review" }))).toBe(true)
		expect(app.control.state().sent.aztec).toBe(sent)
	})

	test("a step that reverts and is then read included at the finalized block ends the series as sent, offering nothing again", async () => {
		let app: ReturnType<typeof renderApp> | undefined
		const b = batches(async (n, send, on) => {
			if (n === 2) app?.control.failNext("exitPrivate", "REVERTED")
			return send(on)
		})
		// Its block is replaced before it is final, and another block carries the same transaction.
		const included = (s: DataSource): DataSource => ({
			...b.patch(s),
			clock: { ...s.clock, aztecFinalized: async () => Number.MAX_SAFE_INTEGER },
			receipts: receiptsReading(s, async () => ({ status: "success" })),
		})
		app = renderApp({ store: withLabels([10, 10, 10, 10]), patch: included, poll: 50 })
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "80")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("done")
		expect(dialog.queryByRole("button", { name: /Withdraw the remaining/ })).toBeNull()
	})

	/**
	 * A withdrawal whose steps `reverts`, counted across series, revert, each receipt read pending until
	 * `later.included`, then included; with `txHash`, every reverted step reports that hash. Balances fail to
	 * read while `later.unreadable`.
	 */
	function revertsThenLands(reverts: readonly number[], store: ReturnType<typeof withLabels>, txHash?: Hex) {
		const later = { included: false, unreadable: false }
		let app: ReturnType<typeof renderApp> | undefined
		const b = batches(async (i, send, on) => {
			if (reverts.includes(i)) app?.control.failNext("exitPrivate", "REVERTED")
			const sent = await send(on)
			return txHash && sent.status === "reverted" ? { ...sent, txHash } : sent
		})
		const patch = (s: DataSource): DataSource => {
			const base = b.patch(s)
			return {
				...base,
				aztec: {
					...base.aztec,
					balancesByLabel: async (owner) => {
						if (later.unreadable) throw new Error("the wallet did not answer")
						return base.aztec.balancesByLabel(owner)
					},
				},
				clock: { ...s.clock, aztecFinalized: async () => Number.MAX_SAFE_INTEGER },
				receipts: receiptsReading(s, async () => (later.included ? { status: "success" } : { status: "pending" })),
			}
		}
		app = renderApp({ store, patch, poll: 50 })
		return { app, later }
	}

	const remaining = (dialog: ReturnType<typeof within>) =>
		Number(/remaining ([\d.]+) USDC/.exec(dialog.getByRole("button", { name: /remaining/ }).textContent ?? "")?.[1])

	/** Takes the remainder offered into the form, which comes back holding exactly that amount. */
	async function takeRest(app: ReturnType<typeof renderApp>, dialog: ReturnType<typeof within>) {
		const rest = remaining(dialog)
		await app.user.click(dialog.getByRole("button", { name: /remaining/ }))
		await waitFor(() => expect(Number((dialog.getByLabelText(/Amount/) as HTMLInputElement).value)).toBe(rest))
	}

	/** A long wait: a failed balance read is retried about a second later before a landing ends unread. */
	const endedSlowly = (state: string) =>
		waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe(state), { timeout: 5_000 })

	test("the remaining amount taken into the form while a reverted step waits gives way to the series ended as sent once that step is read included", async () => {
		const { app, later } = revertsThenLands([2], withLabels([10, 10, 10, 10]))
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "80")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("partial")
		const sent = app.control.state().sent.aztec
		await app.user.click(dialog.getByRole("button", { name: "Withdraw the remaining 10 USDC" }))
		await dialog.findByText(pageMessageOf("WAIT_REVERTED", FIXTURE_PAGE))
		later.included = true
		await ended("done")
		expect([dialog.queryByRole("button", { name: /remaining/ }), app.control.state().sent.aztec]).toEqual([null, sent])
	})

	test("a series that lands later names the payee its review confirmed, not the one typed into the form while it waited", async () => {
		const { app, later } = revertsThenLands([2], withLabels([10, 10, 10, 10]))
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "80")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("partial")
		dialog.getByText(PAYEE)
		await app.user.click(dialog.getByRole("button", { name: "Withdraw the remaining 10 USDC" }))
		await app.user.clear(dialog.getByLabelText("Payee on Ethereum"))
		await app.user.type(dialog.getByLabelText("Payee on Ethereum"), ACCOUNTS.owner)
		later.included = true
		await ended("done")
		dialog.getByText(PAYEE)
		expect(dialog.queryByText(ACCOUNTS.owner)).toBeNull()
	})

	test("a middle step that reverts and is then read included leaves only the steps never sent to offer, with no failure and no stop", async () => {
		const txHash: Hex = `0x${"ab".repeat(32)}`
		const { app, later } = revertsThenLands([2], withLabels([10, 10, 10, 10, 10, 10, 10, 10]), txHash)
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "120")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("partial")
		const before = remaining(dialog)
		later.included = true
		await waitFor(() => expect(remaining(dialog)).toBeLessThan(before))
		expect([
			remaining(dialog) > 0,
			dialog.queryByText(/^Transaction 2:/),
			dialog.queryByText("You stopped it before it was submitted."),
		]).toEqual([true, null, null])
		dialog.getByText(/went out in 2 of 3 transactions/)
		expect(within(dialog.getAllByTestId("sent-tx")[1] as HTMLElement).getByText(shortHex(txHash))).toBeTruthy()
		await takeRest(app, dialog)
	})

	test("a middle step read included while its balances fail to read pauses the series over the steps never sent, whose remainder comes back to the form after a Refresh", async () => {
		const { app, later } = revertsThenLands([2], withLabels([10, 10, 10, 10, 10, 10, 10, 10]))
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "120")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("partial")
		const before = remaining(dialog)
		later.unreadable = true
		later.included = true
		await endedSlowly("paused")
		expect(remaining(dialog)).toBeLessThan(before)
		later.unreadable = false
		await app.user.click(dialog.getByRole("button", { name: "Refresh" }))
		await waitFor(() => expect(disabled(dialog.getByRole("button", { name: /remaining/ }))).toBe(false))
		await takeRest(app, dialog)
	})

	test("a later withdrawal whose revert reports a hash the page already landed, unread, stays failed when the page lands that hash again", async () => {
		const { app, later } = revertsThenLands([2, 3], withLabels([10, 10, 10, 10]), "0x01")
		const dialog = await open(app, "Withdraw to Ethereum")
		await app.user.click((await review(app, dialog, "80")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("partial")
		later.unreadable = true
		later.included = true
		await endedSlowly("done")
		later.unreadable = false
		await app.user.click(dialog.getByRole("button", { name: "Close" }))
		const withdraw = within(screen.getByTestId("labels-actions")).getByRole("button", { name: "Withdraw to Ethereum" })
		await waitFor(() => expect(disabled(withdraw)).toBe(false), { timeout: 5_000 })
		await app.user.click(withdraw)
		const again = within(await screen.findByTestId("action-dialog"))
		await app.user.click((await review(app, again, "10")).getByRole("button", { name: "Withdraw to Ethereum" }))
		await ended("failed")
		// The page reads that hash included again and lands it once more, which ends the wait it started.
		const unshield = () => within(screen.getByTestId("labels-actions")).getByRole("button", { name: "Unshield", hidden: true })
		await waitFor(() => expect(disabled(unshield())).toBe(false))
		expect(screen.getByTestId("action-dialog").dataset.state).toBe("failed")
	})
})
