// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, test } from "vitest"
import { messageOf } from "../../data/errors"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { STAGE_COPY } from "../../data/pending"
import type { AztecAddress } from "../../data/stack-types"
import { labelRow, noteRow, renderApp, sections, signIn } from "../../test-utils/app"
import { shortHex } from "../../ui"

afterEach(cleanup)

const A = ACCOUNTS.aztec
const B = ACCOUNTS.aztec2
const OTHER = `0x${"2d".repeat(32)}` as AztecAddress

function tab(address: string): HTMLElement {
	const found = screen.getAllByTestId("aztec-account").find((t) => t.dataset.address === address)
	if (!found) throw new Error(`no tab for ${address}`)
	return found
}

/** Connects the fixture wallet with both of its accounts shared. */
async function connectBoth(app: ReturnType<typeof renderApp>): Promise<void> {
	act(() => app.control.shareSecondAccount())
	await app.user.click(screen.getByTestId("connect-button"))
	await app.user.click(await screen.findByTestId("wallet-option"))
	await app.user.click(await screen.findByTestId("emoji-confirm"))
	await waitFor(() => expect(screen.getAllByTestId("aztec-account")).toHaveLength(2))
}

describe("several Aztec accounts", () => {
	test("show as named tabs; a pick moves the panel and the header to that account, and a new connection starts on the first", async () => {
		const app = renderApp()
		await connectBoth(app)
		expect([tab(A).textContent, tab(B).textContent]).toEqual([`Fixture account·${shortHex(A)}`, `Fixture savings·${shortHex(B)}`])
		expect([tab(A).getAttribute("aria-pressed"), tab(B).getAttribute("aria-pressed")]).toEqual(["true", "false"])
		const panel = screen.getByTestId("connect-panel")
		expect(await screen.findAllByTestId("label-row")).toHaveLength(2)

		await app.user.click(tab(B))
		expect([panel.dataset.account, tab(B).getAttribute("aria-pressed")]).toEqual([B, "true"])
		await screen.findByText("No private balance on this account yet")
		const header = screen.getByRole("heading", { name: "Label bridge" }).closest("header") as HTMLElement
		expect(within(header).getByTitle(B).textContent).toBe(`AztecFixture walletFixture savings${shortHex(B)}`)
		await app.user.click(screen.getByRole("button", { name: "Copy address" }))
		expect([await navigator.clipboard.readText(), screen.getByRole("status", { name: "" }).textContent]).toEqual([B, "Copied"])
		await app.user.click(within(header).getByRole("button", { name: "Details" }))
		expect(screen.getByText("Selected Aztec account").nextElementSibling?.textContent).toBe(`Fixture savings · ${B}`)

		await app.user.click(screen.getByTestId("disconnect-button"))
		await connectBoth(app)
		expect(tab(A).getAttribute("aria-pressed")).toBe("true")
		expect(screen.getByTestId("connect-panel").dataset.account).toBe(A)
	})

	test("a private send to the other account is one tap, and the funds show on that account's tab", async () => {
		const app = renderApp()
		await connectBoth(app)
		await screen.findAllByTestId("label-row")
		await app.user.click(labelRow(LABELS.active).getByRole("button", { name: "Send from this label" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		const own = dialog.getAllByTestId("own-recipient")
		expect(own.map((b) => b.dataset.address)).toEqual([B])
		await app.user.click(own[0] as HTMLElement)
		expect([(dialog.getByLabelText("Recipient on Aztec") as HTMLInputElement).value, own[0]?.getAttribute("aria-pressed")]).toEqual([
			B,
			"true",
		])
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await waitFor(() => expect(screen.getByTestId("action-dialog").dataset.state).toBe("done"))
		expect(app.control.state().balances).toContainEqual({ owner: B, label: LABELS.active.toString(), value: "5000000" })

		await app.user.click(dialog.getByRole("button", { name: "Close" }))
		await app.user.click(tab(B))
		await waitFor(() => expect(screen.getAllByTestId("label-row")).toHaveLength(1))
		expect(labelRow(LABELS.active).getByText("5")).toBeTruthy()
	})

	test("the bridge goes into the picked account", async () => {
		const app = renderApp()
		await signIn(app.user)
		await connectBoth(app)
		await app.user.click(tab(B))
		await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
		const form = within(await screen.findByTestId("bridge-form"))
		expect(form.getByTitle(B).textContent).toBe(`Fixture savings·${shortHex(B)}`)
	})

	/** Leaves the open bridge for Balances, picks `account`, and goes back to the bridge without opening it again. */
	async function pickDuringBridge(app: ReturnType<typeof renderApp>, account: string): Promise<HTMLElement> {
		await app.user.click(screen.getByRole("button", { name: "Back to balances" }))
		await app.user.click(tab(account))
		await app.user.click(sections().getByRole("button", { name: "Bridge" }))
		return screen.findByTestId("bridge-form")
	}

	test("a failed bridge shows and retries the account it was sent to, whichever is picked after", async () => {
		const app = renderApp()
		await signIn(app.user)
		await connectBoth(app)
		act(() => app.control.selectL1Account("sender"))
		await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
		await app.user.type(screen.getByLabelText(/Amount to bridge/), "70")
		const button = () => within(screen.getByTestId("bridge-form")).getByRole<HTMLButtonElement>("button", { name: "Bridge to Aztec" })
		await waitFor(() => expect(button().disabled).toBe(false))
		app.control.hangNext("prove")
		await app.user.click(button())
		await screen.findByTestId("proving")
		act(() => app.control.advance(5))
		await screen.findByText(messageOf("PROVE_TIMEOUT"))

		const form = within(await pickDuringBridge(app, B))
		expect([form.queryByTitle(A) !== null, form.queryByTitle(B)]).toEqual([true, null])
		await app.user.click(screen.getByRole("button", { name: "Prove again" }))
		await waitFor(() => expect(["mined", "claimable"]).toContain(screen.getByTestId("bridge-screen").dataset.step))
		// The screen now names the journal record's recipient: the one the retry sent to.
		const shown = within(screen.getByTestId("bridge-screen"))
		expect([shown.queryByTitle(A) !== null, shown.queryByTitle(B)]).toEqual([true, null])
	})

	test("a recipient check that failed for one account starts over for the account picked after", async () => {
		const app = renderApp()
		await signIn(app.user)
		await connectBoth(app)
		app.control.failNext("preflight", "RPC_FAILED")
		await app.user.click(noteRow(0x1001n).getByRole("button", { name: "Bridge to Aztec" }))
		await screen.findByText(messageOf("RPC_FAILED"))

		const form = await pickDuringBridge(app, B)
		await waitFor(() => expect(form.dataset.phase).toBe("ready"))
		expect([screen.queryByTestId("bridge-failure"), within(form).queryByTitle(B) !== null]).toEqual([null, true])
	})

	test("a send from one account shows its pending change on that account only, and the other's tab names it", async () => {
		const app = renderApp()
		await connectBoth(app)
		await screen.findAllByTestId("label-row")
		act(() => app.control.hangNext("transferPrivate"))
		await app.user.click(labelRow(LABELS.active).getByRole("button", { name: "Send from this label" }))
		const dialog = within(await screen.findByTestId("action-dialog"))
		await app.user.type(dialog.getByLabelText(/Amount/), "5")
		await app.user.type(dialog.getByLabelText("Recipient on Aztec"), OTHER)
		await app.user.click(dialog.getByRole("button", { name: "Send" }))
		await dialog.findByText(STAGE_COPY.wallet.title)
		await app.user.click(dialog.getByRole("button", { name: "Close" }))
		const pending = () => screen.queryByText("−5 pending")
		expect(pending()).not.toBeNull()
		await app.user.click(tab(B))
		expect(pending()).toBeNull()
		expect(screen.getByTestId("tx-status").textContent).toMatch(/^Sending 5 USDC privately from Fixture account/)
	})
})
