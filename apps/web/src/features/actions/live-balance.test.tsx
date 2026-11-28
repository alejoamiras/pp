// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { connectAztec, labelRow, renderApp } from "../../test-utils/app"
import { formatAmount, plainAmount } from "../../ui"

afterEach(cleanup)

const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled

// Only intervals are faked, and they still advance with real time, so the wallet, the dialog and waitFor run as usual.
function pollEverySixSeconds() {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
	onTestFinished(() => void vi.useRealTimers())
}

const decimals = (app: ReturnType<typeof renderApp>) => app.source.deployment.decimals
const upTo = (app: ReturnType<typeof renderApp>, v: bigint) => `Up to ${plainAmount(v, decimals(app))} USDC.`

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
					balancesByLabel: async (owner) =>
						(await s.aztec.balancesByLabel(owner)).map((b) =>
							arrived && b.label === LABELS.active ? { ...b, balance: b.balance + more } : b,
						),
					notesByLabel: async (owner, label) => [
						...(await s.aztec.notesByLabel(owner, label)),
						...(arrived && label === LABELS.active ? [more] : []),
					],
				},
			}),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		await app.user.click(labelRow(LABELS.active).getByRole("button", { name: "Send privately" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		const opened = (await app.source.aztec.notesByLabel(ACCOUNTS.aztec, LABELS.active)).reduce((a, b) => a + b, 0n)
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
		const shield = () => within(screen.getByTestId("public-row")).getByRole("button", { name: "Shield" })
		await waitFor(() => expect(disabled(shield())).toBe(false))
		await app.user.click(shield())
		const dialog = within(await screen.findByTestId("action-dialog"))
		const opened = await app.source.aztec.publicBalance(ACCOUNTS.aztec)
		await dialog.findByText(upTo(app, opened))
		// Elsewhere, 10 leaves the public balance.
		await act(() => app.source.aztec.shield(ACCOUNTS.aztec, 10_000_000n, { epoch: 0, handoff: () => {} }))
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() =>
			expect(screen.getByTestId("public-row").textContent).toContain(formatAmount(opened - 10_000_000n, decimals(app))),
		)
		await dialog.findByText(upTo(app, opened - 10_000_000n))
		await app.user.type(dialog.getByLabelText(/Amount/), plainAmount(opened, decimals(app)))
		expect(disabled(dialog.getByRole("button", { name: "Shield" }))).toBe(true)
	})
})
