// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, test } from "vitest"
import { ACCOUNTS } from "../../data/fixtures/seed"
import type { AztecPort, LabelBalances } from "../../data/ports"
import { connectAztec, renderApp, seededStore } from "../../test-utils/app"

afterEach(cleanup)

const PAST = 1025n

/** `view` as a list cut after its first batch: label 1,025 only in a read of two batches or more. */
const cutAfterOne =
	(view: AztecPort["balancesByLabel"]): AztecPort["balancesByLabel"] =>
	async (owner, read): Promise<LabelBalances> => {
		const { rows } = await view(owner, read)
		return (read?.batches ?? 1) >= 2 ? { rows, complete: true } : { rows: rows.filter((r) => r.label !== PAST), complete: false }
	}

describe("a spend across labels over a cut list", () => {
	test.each([
		["Send", "send"],
		["Withdraw to Ethereum", "withdrawal"],
		["Unshield", "unshield"],
	])("%s says only the labels read so far pay in this %s, and Show more in it reads on until that goes", async (name, noun) => {
		const app = renderApp({
			store: seededStore((s) => {
				s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
			}),
			patch: (s) => ({ ...s, aztec: { ...s.aztec, balancesByLabel: cutAfterOne(s.aztec.balancesByLabel) } }),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		await app.user.click(within(screen.getByTestId("labels-actions")).getByRole("button", { name }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		await dialog.findByText("Not every label is listed")
		dialog.getByText(`This account holds more labels than this page has read, so only the labels read so far pay in this ${noun}.`)
		await app.user.click(dialog.getByRole("button", { name: "Show more" }))
		await waitFor(() => expect(dialog.queryByText("Not every label is listed")).toBeNull(), { timeout: 3000 })
	})
})
