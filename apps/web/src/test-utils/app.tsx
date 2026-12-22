/**
 * Renders the whole app over a fresh fixture world. A "reload" is a second render over the same store,
 * as the browser's `sessionStorage` carries the world across one. Frames resolve at once, and nothing
 * polls unless `poll` sets a refetch interval.
 */
import { type Query, QueryClient } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, onTestFinished, vi } from "vitest"
import { AppRoot } from "../app/AppRoot"
import { ALLOW_LIST_KEY } from "../app/queries"
import { createFixtureSource, type KeyValue } from "../data/fixtures"
import { encode } from "../data/fixtures/codec"
import { seedWorld, type WorldState } from "../data/fixtures/seed"
import { STORAGE_KEY } from "../data/fixtures/world"
import type { ReceiptPort } from "../data/ports"
import type { DataSource } from "../data/source"
import { target } from "../target"

export function memoryStore(): KeyValue {
	const m = new Map<string, string>()
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) }
}

/** A store whose world starts as the seed with `edit` applied, as a reload over that world would find it. */
export function seededStore(edit: (s: WorldState) => void): KeyValue {
	const s = seedWorld(target.l1ChainId)
	edit(s)
	const store = memoryStore()
	store.setItem(STORAGE_KEY, encode(s))
	return store
}

/** `s`'s receipts with every read of a transaction answered by `aztec`, the revert view's included, beside its clock. */
export function receiptsReading(s: DataSource, aztec: ReceiptPort["aztec"]): ReceiptPort {
	return {
		...s.receipts,
		aztec,
		aztecRevertView: async (txHash, blockHash) => ({
			...(await s.receipts.aztecRevertView(txHash, blockHash)),
			receipt: await aztec(txHash),
		}),
	}
}

export { FIXTURE_PAGE } from "./page"

/**
 * The page's query invalidations from this call to the end of the test: how many, and how many reach the allow list's
 * query, which reads the lists again wherever they are shown.
 */
export function invalidations(): () => { all: number; allowList: number } {
	const spy = vi.spyOn(QueryClient.prototype, "invalidateQueries")
	onTestFinished(() => spy.mockRestore())
	const allowList = { queryKey: [ALLOW_LIST_KEY] } as unknown as Query
	const reaches = (f: Parameters<QueryClient["invalidateQueries"]>[0]) =>
		f?.predicate ? f.predicate(allowList) : f?.queryKey === undefined || f.queryKey[0] === ALLOW_LIST_KEY
	return () => ({ all: spy.mock.calls.length, allowList: spy.mock.calls.filter(([f]) => reaches(f)).length })
}

export function renderApp(
	o: { store?: KeyValue; patch?: (s: DataSource) => DataSource; poll?: number; build?: Parameters<typeof createFixtureSource>[1] } = {},
) {
	const { source, control } = createFixtureSource(o.store ?? memoryStore(), o.build)
	const user = userEvent.setup({ pointerEventsCheck: 0 })
	const used = o.patch ? o.patch(source) : source
	const view = render(<AppRoot source={used} frame={async () => {}} poll={o.poll ?? false} />)
	return { source: used, control, user, ...view }
}

type User = ReturnType<typeof userEvent.setup>

/** Clicks the sign-in button once the wallet's account is read and it enables. */
export async function clickSignIn(user: User, name: string | RegExp = /Sign in/): Promise<void> {
	// A disabled ActionButton is a different element (it carries its reason), so query again each time.
	const button = () => screen.getByRole<HTMLButtonElement>("button", { name })
	await waitFor(() => expect(button().disabled).toBe(false))
	await user.click(button())
}

/** Signs in as the pool owner, as the fixture wallet first selects it. */
export async function signIn(user: User): Promise<void> {
	await clickSignIn(user)
	await screen.findByText("Notes by label")
}

/** The top navigation, where each view is a button and the shown one carries `aria-current="page"`. */
export function sections() {
	return within(screen.getByRole("navigation", { name: "Sections" }))
}

export async function connectAztec(user: User): Promise<void> {
	await user.click(screen.getByTestId("connect-button"))
	await user.click(await screen.findByTestId("wallet-option"))
	await user.click(await screen.findByTestId("emoji-confirm"))
	await screen.findByTestId("aztec-account")
}

function byData(testId: string, key: string, value: bigint): HTMLElement {
	const row = screen.getAllByTestId(testId).find((r) => r.dataset[key] === value.toString())
	if (!row) throw new Error(`no ${testId} with ${key} ${value}`)
	return row
}

/** One pool note's row, scoped for `within`. */
export const noteRow = (commitment: bigint) => within(byData("note-row", "commitment", commitment))

/** One Aztec label's row, scoped for `within`. */
export const labelRow = (label: bigint) => within(byData("label-row", "label", label))

/** One label's public notes row, scoped for `within`. */
export const publicNoteRow = (label: bigint) => within(byData("public-note-row", "label", label))
