// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, test } from "vitest"
import { messageOf } from "../../data/errors"
import { clickSignIn, renderApp, seededStore, signIn } from "../../test-utils/app"

afterEach(cleanup)

const dialog = () => within(screen.getByTestId("deposit-dialog"))
const button = (name: string) => dialog().getByRole<HTMLButtonElement>("button", { name })

/** Each progress step's name (after its spoken status) and status, in order. */
const progress = () =>
	within(screen.getByRole("list", { name: "Deposit progress" }))
		.getAllByRole("listitem")
		.map((li) => [li.children[1]?.lastChild?.textContent, li.dataset.status])

async function openDialog(o: Parameters<typeof renderApp>[0] = {}) {
	const app = renderApp(o)
	await signIn(app.user)
	await app.user.click(screen.getByRole("button", { name: "Mint and deposit" }))
	return app
}

/** An owner whose balance and allowance cover any deposit, so an intent is its deposit alone. */
const funded = () =>
	seededStore((s) => {
		s.poolAsset = { balance: 10n ** 12n, allowance: 10n ** 12n }
	})

const LANDED = "Your earlier deposit landed"

async function review(user: ReturnType<typeof renderApp>["user"], amount: string) {
	const input = dialog().getByLabelText("Amount (USDC)")
	await user.clear(input)
	await user.type(input, amount)
	await user.click(button("Review"))
}

describe("mint and deposit", () => {
	test("refuses above the maximum and below the minimum before any wallet prompt", async () => {
		const { user, control } = await openDialog()
		dialog().getByText("At most 1000 USDC per deposit.")
		await user.type(dialog().getByLabelText("Amount (USDC)"), "1000.000001")
		dialog().getByText("Enter an amount above zero and at most 1000 USDC, this pool's maximum per deposit.")
		expect(dialog().getByRole<HTMLButtonElement>("button", { name: "Enter a valid amount" }).disabled).toBe(true)
		await review(user, "0.5")
		expect((await dialog().findByTestId("deposit-refused")).dataset.code).toBe("DEPOSIT_BELOW_MINIMUM")
		expect(control.state().sent.l1).toBe(0)
	})

	test("mints the shortfall, approves and deposits in order, each with its own prompt, then lists the note pending", async () => {
		const { user, control } = await openDialog()
		dialog().getByText(/A custom amount makes a deposit easy to link .* This is a demo pool/)
		await review(user, "100")
		for (const [term, value] of [
			["Deposit", "100 USDC"],
			["Pool fee", "0.5 USDC"],
			["Taken from your account", "100.5 USDC"],
			["Minted first", "100.5 USDC"],
		])
			expect(dialog().getByText(term).nextSibling?.textContent).toBe(value)
		await user.click(button("Mint and deposit"))
		await waitFor(() => expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("done"))
		expect(progress()).toEqual([
			["Prove the deposit", "done"],
			["Mint 100.5 USDC", "done"],
			["Approve 100.5 USDC", "done"],
			["Deposit 100 USDC", "done"],
		])
		expect(control.state().sent.l1).toBe(3)
		await user.click(button("Close"))
		const rows = await screen.findAllByTestId("note-row")
		expect(rows.some((r) => within(r).queryByText("Not approved yet") && r.textContent?.includes("100"))).toBe(true)
		expect(rows).toHaveLength(3)
	})

	test("opened from an empty list, the dialog keeps its outcome once the first note replaces that list", async () => {
		const app = renderApp({
			store: seededStore((s) => {
				s.notes = []
				s.bridges = []
			}),
		})
		await clickSignIn(app.user)
		await screen.findByText("No notes yet")
		await app.user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		await review(app.user, "100")
		await app.user.click(button("Mint and deposit"))
		await screen.findByText("Notes by label")
		await waitFor(() => expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("done"))
		dialog().getByText("Deposited")
	})

	test("an unconfirmed step stops the run as such, and nothing more is sent", async () => {
		const { user, control } = await openDialog()
		await review(user, "100")
		act(() => control.failNext("send", "PENDING"))
		await user.click(button("Mint and deposit"))
		expect((await dialog().findByTestId("deposit-failed")).dataset.code).toBe("DEPOSIT_UNCERTAIN")
		dialog().getByText(messageOf("DEPOSIT_UNCERTAIN"))
		expect(progress().map(([, status]) => status)).toEqual(["done", "failed", "todo", "todo"])
		dialog().getByText("unconfirmed")
		expect(control.state().sent.l1).toBe(1)
	})

	test("Start again after an unconfirmed deposit that landed says so and starts no second deposit", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "UNCONFIRMED"))
		await user.click(button("Deposit"))
		expect((await dialog().findByTestId("deposit-failed")).dataset.code).toBe("DEPOSIT_UNCERTAIN")
		await user.click(button("Start again"))
		await dialog().findByText(LANDED)
		expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("done")
		expect(progress()).toEqual([
			["Prove the deposit", "done"],
			["Deposit 100 USDC", "done"],
		])
		expect(dialog().queryByText("unconfirmed")).toBeNull()
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		expect(dialog().queryByRole("button", { name: "Start again" })).toBeNull()
		expect(control.state().sent.l1).toBe(1)
		await user.click(button("Close"))
		await user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		await dialog().findByLabelText("Amount (USDC)")
	})

	test("closed while its deposit is with the wallet, the dialog reopens on that run and offers no second deposit", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.hangNext("send"))
		await user.click(button("Deposit"))
		await waitFor(() =>
			expect(progress()).toEqual([
				["Prove the deposit", "done"],
				["Deposit 100 USDC", "current"],
			]),
		)
		await user.click(button("Close"))
		await user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("running")
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		expect(dialog().queryByRole("button", { name: "Deposit" })).toBeNull()
	})

	test("an unconfirmed deposit is still checked after leaving Balances and coming back", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "UNCONFIRMED"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		await user.click(button("Close"))
		await user.click(screen.getByRole("button", { name: "Exits" }))
		await user.click(screen.getByRole("button", { name: "Balances" }))
		await user.click(await screen.findByRole("button", { name: "Mint and deposit" }))
		expect((await dialog().findByTestId("deposit-failed")).dataset.code).toBe("DEPOSIT_UNCERTAIN")
		await user.click(button("Start again"))
		await dialog().findByText(LANDED)
		expect(control.state().sent.l1).toBe(1)
	})

	test("an unconfirmed deposit's run ends with its session: after signing in again the dialog opens on the form", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "UNCONFIRMED"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		await user.click(button("Close"))
		await user.click(screen.getByRole("button", { name: "Sign out" }))
		await signIn(user)
		await user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		await dialog().findByLabelText("Amount (USDC)")
	})

	test("closed while Start again checks, the dialog reopens on that run and checks again", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "UNCONFIRMED"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		act(() => control.hangNext("landed"))
		await user.click(button("Start again"))
		await dialog().findByText("Checking whether your deposit landed…")
		await user.click(button("Close"))
		await user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		expect((await dialog().findByTestId("deposit-failed")).dataset.code).toBe("DEPOSIT_UNCERTAIN")
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		await user.click(button("Start again"))
		await dialog().findByText(LANDED)
		expect(control.state().sent.l1).toBe(1)
	})

	test("Start again checks a deposit mined as failed, which a reorg can undo, and never an unconfirmed mint", async () => {
		const first = await openDialog()
		await review(first.user, "100")
		act(() => first.control.failNext("send", "PENDING"))
		await first.user.click(button("Mint and deposit"))
		await dialog().findByTestId("deposit-failed")
		act(() => first.control.failNext("landed", "RPC_FAILED"))
		await first.user.click(button("Start again"))
		await dialog().findByLabelText("Amount (USDC)")
		cleanup()

		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "REVERTED"))
		await user.click(button("Deposit"))
		expect((await dialog().findByTestId("deposit-failed")).dataset.code).toBe("DEPOSIT_STEP_REVERTED")
		act(() => control.failNext("landed", "RPC_FAILED"))
		await user.click(button("Start again"))
		await dialog().findByText(messageOf("RPC_FAILED"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
	})

	test("Start again after a deposit still waiting to be mined says so and starts nothing, until it drops out", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "PENDING"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		await user.click(button("Start again"))
		expect((await dialog().findByTestId("deposit-recheck")).dataset.code).toBe("DEPOSIT_PENDING")
		dialog().getByText(messageOf("DEPOSIT_PENDING"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		act(() => control.dropPendingTxs())
		await user.click(button("Start again"))
		await dialog().findByLabelText("Amount (USDC)")
		expect(control.state().sent.l1).toBe(1)
	})

	test("Start again after an unconfirmed deposit not in the pool starts over, and a failed read starts nothing", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "LOST"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		act(() => control.failNext("landed", "RPC_FAILED"))
		await user.click(button("Start again"))
		await dialog().findByText(messageOf("RPC_FAILED"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		await user.click(button("Start again"))
		await dialog().findByLabelText("Amount (USDC)")
		expect(dialog().queryByText(LANDED)).toBeNull()
		// The fixture counts no lost send, so this is nothing sent since.
		expect(control.state().sent.l1).toBe(0)
		await user.click(button("Close"))
		await user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		await dialog().findByLabelText("Amount (USDC)")
	})

	test("an operator's pool offers no deposit", async () => {
		const { user } = renderApp({
			store: seededStore((s) => {
				s.operator = true
			}),
		})
		await signIn(user)
		expect(screen.queryByRole("button", { name: "Mint and deposit" })).toBeNull()
	})
})
