// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, test } from "vitest"
import { BridgeFailure } from "../../data/errors"
import { ACCOUNTS } from "../../data/fixtures/seed"
import type { PagesRead } from "../../data/paging"
import type { AztecPort, LabelBalances } from "../../data/ports"
import { connectAztec, labelRow, publicNoteRow, renderApp, seededStore } from "../../test-utils/app"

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
	test("Show more lists label 1,025 with its action; a refresh keeps it, another account goes back to the first batch", async () => {
		const reads: number[] = []
		const app = renderApp({
			store: seededStore((s) => {
				s.publicNotes?.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
				s.shareSecond = true
			}),
			patch: (s) => {
				const view = cutAfterOne(s.aztec.publicNotesByLabel)
				return {
					...s,
					aztec: {
						...s.aztec,
						publicNotesByLabel: (o, r) => {
							reads.push(batchesOf(r))
							return view(o, r)
						},
					},
				}
			},
		})
		await app.user.click(screen.getByTestId("connect-button"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-confirm"))
		await screen.findByText("Not every label is listed")
		expect(rowsOf("public-note-row")).not.toContain(PAST)

		await app.user.click(showMore())
		await waitFor(() => publicNoteRow(PAST))
		expect(screen.queryByText("Not every label is listed")).toBeNull()
		await app.user.click(publicNoteRow(PAST).getByRole("button", { name: "Unshield" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		await app.user.type(dialog.getByLabelText(/Amount/), "1")
		await waitFor(() => expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Unshield" }).disabled).toBe(false))
		await app.user.click(dialog.getByRole("button", { name: "Cancel" }))

		const before = reads.length
		await app.user.click(refresh())
		await waitFor(() => expect(reads.length).toBeGreaterThan(before))
		expect(reads.at(-1)).toBe(2)
		publicNoteRow(PAST)

		const account = (a: string) => screen.getAllByTestId("aztec-account").find((b) => b.dataset.address === a) as HTMLElement
		await app.user.click(account(ACCOUNTS.aztec2))
		await app.user.click(account(ACCOUNTS.aztec))
		await screen.findByText("Not every label is listed")
		expect([reads.at(-1), rowsOf("public-note-row").includes(PAST)]).toEqual([1, false])
	})

	test("one pass at a time, the rows staying as read until it ends; a failed Show more keeps them and offers it again", async () => {
		const gate = { held: null as Promise<void> | null, fail: false, running: 0, most: 0 }
		const app = renderApp({
			store: seededStore((s) => {
				s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
			}),
			patch: (s) => {
				const view = cutAfterOne(s.aztec.balancesByLabel)
				const balancesByLabel: AztecPort["balancesByLabel"] = async (o, r) => {
					gate.most = Math.max(gate.most, ++gate.running)
					try {
						await gate.held
						if (batchesOf(r) === 2 && gate.fail) throw new BridgeFailure("RPC_FAILED")
						return await view(o, r)
					} finally {
						gate.running--
					}
				}
				return { ...s, aztec: { ...s.aztec, balancesByLabel } }
			},
		})
		await connectAztec(app.user)
		await screen.findByText("Not every label is listed")
		const first = rowsOf("label-row")

		gate.fail = true
		await app.user.click(showMore())
		await screen.findByText("We could not read more labels. Try again.")
		expect(rowsOf("label-row")).toEqual(first)
		gate.fail = false

		const release = Promise.withResolvers<void>()
		gate.held = release.promise
		await app.user.click(refresh())
		await app.user.click(showMore())
		screen.getByRole("button", { name: "Reading more labels…" })
		await app.user.click(refresh())
		expect([gate.running, rowsOf("label-row")]).toEqual([1, first])
		gate.held = null
		release.resolve()
		await waitFor(() => labelRow(PAST))
		await waitFor(() => expect(gate.running).toBe(0))
		expect([gate.most, screen.queryByText("Not every label is listed")]).toEqual([1, null])
	})

	test("a Show more a refresh overtakes lands no rows of its own: the refresh's pass, started after, reads its batch", async () => {
		const reads: number[] = []
		const holds: PromiseWithResolvers<void>[] = []
		const app = renderApp({
			store: seededStore((s) => {
				s.aztecNotes.push({ owner: ACCOUNTS.aztec, label: PAST, value: 1_000_000n })
			}),
			patch: (s) => {
				const view = cutAfterOne(s.aztec.balancesByLabel)
				const balancesByLabel: AztecPort["balancesByLabel"] = async (o, r) => {
					reads.push(batchesOf(r))
					await holds.shift()?.promise
					return view(o, r)
				}
				return { ...s, aztec: { ...s.aztec, balancesByLabel } }
			},
		})
		await connectAztec(app.user)
		await screen.findByText("Not every label is listed")
		const [more, refreshed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
		holds.push(more, refreshed)
		const before = reads.length
		await app.user.click(showMore())
		await waitFor(() => expect(reads.length).toBe(before + 1))
		await app.user.click(refresh())
		more.resolve()
		await waitFor(() => expect(reads.slice(before)).toEqual([2, 2]))
		expect(rowsOf("label-row")).not.toContain(PAST)
		refreshed.resolve()
		await waitFor(() => labelRow(PAST))
	})
})
