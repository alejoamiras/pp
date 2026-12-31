// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, test } from "vitest"
import { BridgeFailure } from "../../data/errors"
import { ACCOUNTS } from "../../data/fixtures/seed"
import type { PagesRead } from "../../data/paging"
import type { AztecPort, LabelBalances } from "../../data/ports"
import { connectAztec, labelRow, renderApp, seededStore } from "../../test-utils/app"
import { plainAmount } from "../../ui"

afterEach(cleanup)

const PAST = 1025n
const batchesOf = (read?: PagesRead) => read?.batches ?? 1
/**
 * `view` as a list cut after its first batch: label 1,025 only in a read of two batches or more. The adapter's own
 * test reads the real bound; 1,024 rows here would cost the suite seconds per render.
 */
const cutAfterOne =
	(view: AztecPort["balancesByLabel"]): AztecPort["balancesByLabel"] =>
	async (owner, read): Promise<LabelBalances> => {
		const { rows } = await view(owner, read)
		return batchesOf(read) >= 2 ? { rows, complete: true } : { rows: rows.filter((r) => r.label !== PAST), complete: false }
	}
const showMore = () => screen.getByRole("button", { name: "Show more" })
const refresh = () => screen.getByRole("button", { name: "Refresh" })
const rowsOf = (testId: string) => screen.getAllByTestId(testId).map((r) => BigInt(r.dataset.label ?? ""))

describe("labels past the first batch", () => {
	test("Show more lists label 1,025 with its action; a refresh keeps it, and so does picking another account and back", async () => {
		const reads: number[] = []
		const app = renderApp({
			store: seededStore((s) => {
				s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
				s.allowList.pool.push(PAST)
				s.shareSecond = true
			}),
			patch: (s) => {
				const view = cutAfterOne(s.aztec.balancesByLabel)
				const balancesByLabel: AztecPort["balancesByLabel"] = (o, r) => {
					reads.push(batchesOf(r))
					return view(o, r)
				}
				return { ...s, aztec: { ...s.aztec, balancesByLabel } }
			},
		})
		await app.user.click(screen.getByTestId("connect-button"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-confirm"))
		await screen.findByText("Not every label is listed")
		expect(rowsOf("label-row")).not.toContain(PAST)

		await app.user.click(showMore())
		await waitFor(() => labelRow(PAST))
		expect(screen.queryByText("Not every label is listed")).toBeNull()
		const send = () => labelRow(PAST).getByRole<HTMLButtonElement>("button", { name: "Send from this label" })
		await waitFor(() => expect(send().disabled).toBe(false))
		await app.user.click(send())
		const dialog = within(await screen.findByTestId("action-dialog"))
		await dialog.findByText(`Up to ${plainAmount(1_000_000n, app.source.deployment.decimals)} USDC.`)
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))

		const before = reads.length
		await app.user.click(refresh())
		await waitFor(() => expect(reads.length).toBeGreaterThan(before))
		expect(reads.at(-1)).toBe(2)
		labelRow(PAST)

		const account = (a: string) => screen.getAllByTestId("aztec-account").find((b) => b.dataset.address === a) as HTMLElement
		const switched = reads.length
		await app.user.click(account(ACCOUNTS.aztec2))
		await app.user.click(account(ACCOUNTS.aztec))
		// The other account's reads, each of its first batch alone, then this one's again, over the batches it holds.
		await waitFor(() => expect(reads.slice(switched).join(" ")).toMatch(/^(1 )+2$/))
		await waitFor(() => labelRow(PAST))
	})

	test("a failed Show more keeps the rows read and says so, reading the list again as shown; a later one lands", async () => {
		const reads: number[] = []
		let fail = true
		const held = Promise.withResolvers<void>()
		const app = renderApp({
			store: seededStore((s) => {
				s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
			}),
			patch: (s) => {
				const view = cutAfterOne(s.aztec.balancesByLabel)
				const balancesByLabel: AztecPort["balancesByLabel"] = async (o, r) => {
					reads.push(batchesOf(r))
					if (batchesOf(r) === 2 && fail) {
						await held.promise
						throw new BridgeFailure("RPC_FAILED")
					}
					return view(o, r)
				}
				return { ...s, aztec: { ...s.aztec, balancesByLabel } }
			},
		})
		await connectAztec(app.user)
		await screen.findByText("Not every label is listed")
		const first = rowsOf("label-row")
		const before = reads.length

		await app.user.click(showMore())
		await screen.findByRole("button", { name: "Reading more labels…" })
		expect(rowsOf("label-row")).toEqual(first)
		held.resolve()
		await screen.findByText("We could not read more labels. Try again.", {}, { timeout: 3000 })
		// The query's one retry, after its delay, reads the batches shown.
		await waitFor(() => expect(reads.slice(before)).toEqual([2, 1]), { timeout: 3000 })
		expect(rowsOf("label-row")).toEqual(first)

		fail = false
		await app.user.click(showMore())
		await waitFor(() => labelRow(PAST))
		expect(screen.queryByText("We could not read more labels. Try again.")).toBeNull()
	})

	test("a cut list qualifies the private total with Notes closed, and Show more beside it reads on until the qualifier goes", async () => {
		const app = renderApp({
			store: seededStore((s) => {
				s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
			}),
			patch: (s) => ({ ...s, aztec: { ...s.aztec, balancesByLabel: cutAfterOne(s.aztec.balancesByLabel) } }),
		})
		await connectAztec(app.user)
		const notes = screen.getByTestId("notes")
		await app.user.click(within(notes).getByText("Notes"))
		expect((notes as HTMLDetailsElement).open).toBe(false)
		const { symbol } = app.source.deployment
		const total = (qualifier: string) => screen.getByText(`${symbol} ${qualifier}`).parentElement?.textContent
		await waitFor(() => expect(total("private, labels read so far")).toMatch(/^46/))
		const notice = screen.getByText("Not every label is listed")
		expect(notes.contains(notice)).toBe(false)
		await app.user.click(showMore())
		await waitFor(() => expect(total("private")).toMatch(/^47/))
		expect(screen.queryByText("Not every label is listed")).toBeNull()
	})

	test("a send across labels says it pays from the labels read so far, and Show more in it reads on until that goes", async () => {
		const app = renderApp({
			store: seededStore((s) => {
				s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
			}),
			patch: (s) => ({ ...s, aztec: { ...s.aztec, balancesByLabel: cutAfterOne(s.aztec.balancesByLabel) } }),
		})
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		await app.user.click(screen.getByRole("button", { name: "Send" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		// Label 1,025 is on no allow list: once read, the send names it among those it leaves out.
		const leftOut = () =>
			within(dialog.getByTestId("send-room"))
				.queryAllByTestId("left-out")
				.map((r) => BigInt(r.querySelector<HTMLElement>("[data-label]")?.dataset.label ?? ""))
		await dialog.findByText("Not every label is listed")
		expect(leftOut()).not.toContain(PAST)
		await app.user.click(dialog.getByRole("button", { name: "Show more" }))
		await waitFor(() => expect(leftOut()).toContain(PAST), { timeout: 3000 })
		expect(dialog.queryByText("Not every label is listed")).toBeNull()
	})
})
