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

	test("a label balance that drops while its send is open lowers the dialog's cap at the next refetch", async () => {
		pollEverySixSeconds()
		const app = renderApp({ poll: 6_000 })
		await connectAztec(app.user)
		const opened = await activeTotal(app)
		const dialog = await open(app, onLabel("Send from this label"))
		await dialog.findByText(upTo(app, opened))
		// Elsewhere, 10 leaves the label.
		await act(() =>
			app.source.aztec.transferPrivate(
				ACCOUNTS.aztec,
				{ to: ACCOUNTS.aztec2, amount: 10_000_000n, label: LABELS.active },
				{ epoch: 0, handoff: () => {}, live: () => true },
			),
		)
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		const row = () => screen.getAllByTestId("label-row").find((r) => r.dataset.label === LABELS.active.toString())
		await waitFor(() => expect(row()?.textContent).toContain(formatAmount(opened - 10_000_000n, decimals(app))))
		await dialog.findByText(upTo(app, opened - 10_000_000n))
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), ACCOUNTS.aztec2)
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

	test("a dialog reads its balance once as it opens", async () => {
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				aztec: {
					...s.aztec,
					balancesByLabel: (owner) => {
						reads++
						return s.aztec.balancesByLabel(owner)
					},
				},
			}),
		})
		await connectAztec(app.user)
		// The row has read its balances and offers its actions before anything is counted.
		await waitFor(() => expect(disabled(onLabel("Send from this label")())).toBe(false))
		const atSend = reads
		await open(app, onLabel("Send from this label"))
		await waitFor(() => expect(reads).toBe(atSend + 1))
	})
})
