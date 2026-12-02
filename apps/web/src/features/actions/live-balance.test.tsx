// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { connectAztec, labelRow, renderApp } from "../../test-utils/app"
import { formatAmount, plainAmount } from "../../ui"

afterEach(cleanup)

type App = ReturnType<typeof renderApp>

const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled
const decimals = (app: App) => app.source.deployment.decimals
const upTo = (app: App, v: bigint) => `Up to ${plainAmount(v, decimals(app))} USDC.`

// Intervals (and timeouts, when asked) are faked and still advance with real time, so the wallet, the dialog and
// waitFor run as usual.
function pollEverySixSeconds(timeouts = false) {
	const also = timeouts ? (["setTimeout", "clearTimeout"] as const) : []
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", ...also], shouldAdvanceTime: true })
	onTestFinished(() => void vi.useRealTimers())
}

/** Clicks a row's action once it enables: a label's waits on the allow list as well as its balance. */
async function open(app: App, button: () => HTMLElement) {
	await waitFor(() => expect(disabled(button())).toBe(false))
	await app.user.click(button())
	return within(await screen.findByTestId("action-dialog"))
}
const onLabel = (name: string) => () => labelRow(LABELS.active).getByRole("button", { name })
const onPublic = (name: string) => () => within(screen.getByTestId("public-row")).getByRole("button", { name })

const activeTotal = async (app: App) => (await app.source.aztec.notesByLabel(ACCOUNTS.aztec, LABELS.active)).reduce((a, b) => a + b, 0n)

describe("an open dialog's balance", () => {
	test("funds that reach a label while its send is open raise the dialog's cap at the next refetch", async () => {
		pollEverySixSeconds()
		const more = 10_000_000n
		let arrived = false
		const app = renderApp({
			poll: 6_000,
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: async (owner) => {
						const read = await s.aztec.balancesByLabel(owner)
						const rows = read.rows.map((b) => (arrived && b.label === LABELS.active ? { ...b, balance: b.balance + more } : b))
						return { ...read, rows }
					},
					notesByLabel: async (owner, label) => [
						...(await s.aztec.notesByLabel(owner, label)),
						...(arrived && label === LABELS.active ? [more] : []),
					],
				},
			}),
		})
		await connectAztec(app.user)
		const opened = await activeTotal(app)
		const dialog = await open(app, onLabel("Send from this label"))
		await dialog.findByText(upTo(app, opened))
		arrived = true
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		// The row behind the dialog has read the new balance by now.
		const row = () => screen.getAllByTestId("label-row").find((r) => r.dataset.label === LABELS.active.toString())
		await waitFor(() => expect(row()?.textContent).toContain(formatAmount(opened + more, decimals(app))))
		await dialog.findByText(upTo(app, opened + more))
	})

	test("a public balance that drops while its shield is open lowers the dialog's cap at the next refetch", async () => {
		pollEverySixSeconds()
		const app = renderApp({ poll: 6_000 })
		await connectAztec(app.user)
		const dialog = await open(app, onPublic("Shield"))
		const opened = await app.source.aztec.publicBalance(ACCOUNTS.aztec)
		await dialog.findByText(upTo(app, opened))
		// Elsewhere, 10 leaves the public balance.
		await act(() =>
			app.source.aztec.shield(ACCOUNTS.aztec, { to: ACCOUNTS.aztec, amount: 10_000_000n }, { epoch: 0, handoff: () => {} }),
		)
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() =>
			expect(screen.getByTestId("public-row").textContent).toContain(formatAmount(opened - 10_000_000n, decimals(app))),
		)
		await dialog.findByText(upTo(app, opened - 10_000_000n))
		await app.user.type(dialog.getByLabelText(/Amount/), plainAmount(opened, decimals(app)))
		expect(disabled(dialog.getByRole("button", { name: "Enter a valid amount" }))).toBe(true)
	})

	test("a balance read that fails under an open dialog leaves nothing to spend until the next good read", async () => {
		// Timeouts too: the page asks a failed read once more after 1 s, which fake time steps past.
		pollEverySixSeconds(true)
		let failing = false
		let failed = 0
		const app = renderApp({
			poll: 6_000,
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: async (owner) => {
						if (failing) {
							failed++
							throw new Error("the node is unreachable")
						}
						return s.aztec.balancesByLabel(owner)
					},
				},
			}),
		})
		await connectAztec(app.user)
		const opened = await activeTotal(app)
		const dialog = await open(app, onLabel("Send from this label"))
		await dialog.findByText(upTo(app, opened))
		failing = true
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() => expect(failed).toBeGreaterThan(0))
		await act(async () => {})
		await act(() => vi.advanceTimersByTimeAsync(1_000))
		// Home has given up on the read, after its retry.
		await screen.findByText("We could not read your private balances")
		expect(failed).toBe(2)
		await dialog.findByText(upTo(app, 0n))
		failing = false
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await dialog.findByText(upTo(app, opened))
	})

	test("a dialog reads only the balance it spends from, once as it opens", async () => {
		const reads = { labels: 0, public: 0 }
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: (owner) => {
						reads.labels++
						return s.aztec.balancesByLabel(owner)
					},
					publicBalance: (owner) => {
						reads.public++
						return s.aztec.publicBalance(owner)
					},
				},
			}),
		})
		await connectAztec(app.user)
		// Both rows have read their balances and offer their actions before anything is counted.
		await waitFor(() => expect([disabled(onPublic("Shield")()), disabled(onLabel("Send from this label")())]).toEqual([false, false]))
		const atShield = { ...reads }
		const shield = await open(app, onPublic("Shield"))
		await waitFor(() => expect(reads.public).toBe(atShield.public + 1))
		expect(reads.labels, "opening Shield reads no private balance").toBe(atShield.labels)
		await app.user.click(shield.getByRole("button", { name: "Cancel" }))
		await waitFor(() => expect(screen.queryByTestId("action-dialog")).toBeNull())
		const atSend = { ...reads }
		await open(app, onLabel("Send from this label"))
		await waitFor(() => expect(reads.labels).toBe(atSend.labels + 1))
		expect(reads.public, "opening Send reads no public balance").toBe(atSend.public)
	})
})
