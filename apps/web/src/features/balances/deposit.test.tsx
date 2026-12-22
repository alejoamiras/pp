// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import type { Hash } from "viem"
import { afterEach, describe, expect, test, vi } from "vitest"
import { messageOf, type UiCode } from "../../data/errors"
import { FIXTURE_DEPOSIT } from "../../data/fixtures/deposit"
import type { DepositIntent, DepositSeen } from "../../data/ports"
import { clickSignIn, connectAztec, renderApp, seededStore, signIn } from "../../test-utils/app"
import { checkLanded, type Run } from "./DepositDialog"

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

/** An owner whose balance covers any deposit and whose allowance is exactly a 100 USDC deposit's debit, so that intent is its deposit alone. */
const funded = () =>
	seededStore((s) => {
		s.poolAsset = { balance: 10n ** 12n, allowance: 100_000_000n + (100_000_000n * FIXTURE_DEPOSIT.feeBps) / 10_000n }
	})

const LANDED = "Your earlier deposit landed"

async function review(user: ReturnType<typeof renderApp>["user"], amount: string) {
	const input = dialog().getByLabelText("Amount (USDC)")
	await user.clear(input)
	await user.type(input, amount)
	await user.click(button("Review"))
}

describe("mint and deposit", () => {
	// Fails if the own pool's dialog offers a deposit without saying that its test list stops approving others' deposits
	// at either cap, past which a deposit still lands and is never approved.
	test("states the test list's caps on others' deposits, and that a deposit past either lands but is never approved", async () => {
		await openDialog()
		const caps = dialog().getByTestId("deposit-caps").textContent ?? ""
		expect(caps).toMatch(/at most 2000 deposits/)
		expect(caps).toMatch(/100000 USDC in all/)
		expect(caps).toMatch(/lands in the pool but is never approved/)
		expect(caps).toMatch(/can't tell how much of either is left/)
		// The list's exempt accounts are the ones it is told to approve always, which may be none.
		expect(caps).toMatch(/other than those it always approves/)
		expect(caps).not.toMatch(/operator/)
	})

	// Fails if a deposit that no test list caps, as on the local stack, gets the caps note anyway.
	test("states no caps where no test list bounds the deposit", async () => {
		await openDialog({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return session.deposit ? { ...session, deposit: { ...session.deposit, listCaps: null } } : session
					},
				},
			}),
		})
		dialog().getByText("At most 1000 USDC per deposit.")
		expect(dialog().queryByTestId("deposit-caps")).toBeNull()
	})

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

	// Fails if a deposit's end reads the posted lists or checks a label: a check under lists posted meanwhile downloads
	// them from the bot, which would tell whoever runs it when a deposit from this public Ethereum account ended.
	test("reads no list and checks no label when the deposit ends", async () => {
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				allowList: {
					...s.allowList,
					current: async () => {
						reads++
						return s.allowList.current()
					},
					check: async (...a) => {
						reads++
						return s.allowList.check(...a)
					},
				},
			}),
		})
		await signIn(app.user)
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0))
		})
		const before = reads
		expect(before).toBeGreaterThan(0)
		await app.user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		await review(app.user, "100")
		await app.user.click(button("Mint and deposit"))
		await waitFor(() => expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("done"))
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0))
			await new Promise((r) => setTimeout(r, 0))
		})
		expect(reads).toBe(before)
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

	test("reopened while its deposit is with the wallet, the dialog stays on that run and shows how it ended", async () => {
		for (const answer of ["confirm", "reject"] as const) {
			const { user, control } = await openDialog({ store: funded() })
			await review(user, "100")
			act(() => {
				control.holdDeposits()
				if (answer === "reject") control.failNext("send", "REJECTED")
			})
			await user.click(button("Deposit"))
			await waitFor(() => expect(progress()[1]).toEqual(["Deposit 100 USDC", "current"]))
			await user.click(button("Close"))
			await user.click(screen.getByRole("button", { name: "Mint and deposit" }))
			expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("running")
			act(() => control.answerDeposits())
			await waitFor(() => expect(screen.getByTestId("deposit-dialog").dataset.state).toBe(answer === "confirm" ? "done" : "stopped"))
			if (answer === "confirm") dialog().getByText("Deposited")
			else expect(dialog().getByTestId("deposit-failed").dataset.code).toBe("WALLET_REJECTED")
			expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
			cleanup()
		}
	})

	test("closed while its approval is with the wallet, a reopened dialog keeps the user's review when that run stops", async () => {
		const { user, control } = await openDialog({
			store: seededStore((s) => {
				s.poolAsset = { balance: 10n ** 12n, allowance: 0n }
			}),
		})
		await review(user, "100")
		act(() => control.holdDeposits())
		await user.click(button("Deposit"))
		await waitFor(() => expect(progress()[1]).toEqual(["Approve 100.5 USDC", "current"]))
		await user.click(button("Close"))
		await user.click(screen.getByRole("button", { name: "Mint and deposit" }))
		await review(user, "50")
		const reviewKept = async () => {
			await act(() => new Promise((r) => setTimeout(r, 50)))
			expect(screen.getByTestId("deposit-dialog").dataset.state).toBe("review")
			expect(dialog().getByText("Deposit", { selector: "dt" }).nextSibling?.textContent).toBe("50 USDC")
			expect(dialog().queryByTestId("deposit-failed")).toBeNull()
		}
		// The approval lands, and the closed run's deposit step stops short of its handoff.
		act(() => {
			control.holdHandoffs()
			control.answerDeposits()
		})
		await waitFor(() => expect(control.state().sent.l1).toBe(1))
		await reviewKept()
		act(() => control.releaseHandoffs())
		await reviewKept()
		expect(control.state().sent.l1).toBe(1)
	})

	test("Start again looks for a mined or reverted deposit at its receipt's block, and for any other through the pinned read", async () => {
		const hash: Hash = `0x${"a".repeat(64)}`
		const intent = { id: "i" } as DepositIntent
		const held: Run = { intent, done: 0, result: { ok: false, code: "RPC_FAILED", txHash: hash, uncertain: true } }
		const lost: Run = { intent, done: 0, result: { ok: false, code: "DEPOSIT_UNCERTAIN", uncertain: true } }
		const port = (seen: DepositSeen | Error) => ({
			landed: vi.fn(async () => true),
			seek: vi.fn(async () => {
				if (seen instanceof Error) throw seen
				return seen
			}),
		})
		for (const state of ["mined", "reverted"] as const) {
			const p = port("absent")
			expect(await checkLanded({ l1TxState: async () => state }, p, held, intent)).toBe(true)
			expect(p.landed).toHaveBeenCalledWith("i", hash)
			expect(p.seek).not.toHaveBeenCalled()
		}
		const cases: [Run, DepositSeen, boolean | UiCode][] = [
			[held, "landed", true],
			[held, "absent", false],
			[held, "waiting", "DEPOSIT_ACCOUNT_PENDING"],
			[lost, "landed", true],
			[lost, "waiting", "DEPOSIT_ACCOUNT_PENDING"],
			[lost, "absent", false],
			[held, "unmined", "DEPOSIT_NOT_MINED"],
			[lost, "unmined", "DEPOSIT_NOT_MINED"],
		]
		for (const [run, seen, want] of cases) {
			const p = port(seen)
			const l1TxState = vi.fn(async () => "unknown" as const)
			expect(await checkLanded({ l1TxState }, p, run, intent)).toBe(want)
			expect(p.seek).toHaveBeenCalledWith("i")
			expect([p.landed.mock.calls.length, l1TxState.mock.calls.length]).toEqual([0, run === held ? 1 : 0])
		}
		// A pinned read that throws decides nothing: the dialog shows it and keeps the form closed.
		await expect(checkLanded({ l1TxState: async () => "unknown" }, port(new Error("block not found")), lost, intent)).rejects.toThrow()
		const p = port("landed")
		expect(await checkLanded({ l1TxState: async () => "pending" }, p, held, intent)).toBe("DEPOSIT_PENDING")
		expect([p.landed.mock.calls.length, p.seek.mock.calls.length]).toEqual([0, 0])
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
		await waitFor(() => expect(dialog().getByTestId("deposit-recheck").dataset.code).toBe("DEPOSIT_UNCERTAIN"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
	})

	test("Start again after a deposit still waiting to be mined says so and starts nothing; once it drops out, until a transaction takes its nonce", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "PENDING"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		await user.click(button("Start again"))
		expect((await dialog().findByTestId("deposit-recheck")).dataset.code).toBe("DEPOSIT_PENDING")
		dialog().getByText(messageOf("DEPOSIT_PENDING"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		// Dropped everywhere, it may still be in the wallet's own node: the way out is the wallet check, then a reload.
		act(() => control.dropPendingTxs())
		await user.click(button("Start again"))
		await waitFor(() => expect(dialog().getByTestId("deposit-recheck").dataset.code).toBe("DEPOSIT_NOT_MINED"))
		dialog().getByText(messageOf("DEPOSIT_NOT_MINED"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		act(() => control.mineOwnerTx())
		await user.click(button("Start again"))
		await dialog().findByLabelText("Amount (USDC)")
		expect(control.state().sent.l1).toBe(1)
	})

	test("Start again while a transaction from the account waits and the deposit's own hash reads unknown says so and starts nothing, until that one is mined", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "SPED_UP"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		await user.click(button("Start again"))
		expect((await dialog().findByTestId("deposit-recheck")).dataset.code).toBe("DEPOSIT_ACCOUNT_PENDING")
		dialog().getByText(
			"A transaction from your account is still waiting on Ethereum and may be your earlier deposit, so the page will not start another yet. Press Start again in a minute; if it stays waiting, speed it up or cancel it in the wallet that sent it, then press Start again.",
		)
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		// A cancel of the waiting replacement is mined at the deposit's nonce: nothing waits, and the nonce is used.
		act(() => control.mineOwnerTx())
		await user.click(button("Start again"))
		await dialog().findByLabelText("Amount (USDC)")
		expect(control.state().sent.l1).toBe(1)
	})

	test("Start again after an unconfirmed deposit starts over once its nonce is used and the pool lacks it; a failed read starts nothing", async () => {
		const { user, control } = await openDialog({ store: funded() })
		await review(user, "100")
		act(() => control.failNext("send", "LOST"))
		await user.click(button("Deposit"))
		await dialog().findByTestId("deposit-failed")
		act(() => control.failNext("landed", "RPC_FAILED"))
		await user.click(button("Start again"))
		await waitFor(() => expect(dialog().getByTestId("deposit-recheck").dataset.code).toBe("DEPOSIT_UNCERTAIN"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		// Nothing waiting and nothing mined in its place: it may still go out, so the form stays closed.
		await user.click(button("Start again"))
		await waitFor(() => expect(dialog().getByTestId("deposit-recheck").dataset.code).toBe("DEPOSIT_NOT_MINED"))
		expect(dialog().queryByLabelText("Amount (USDC)")).toBeNull()
		act(() => control.mineOwnerTx())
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
