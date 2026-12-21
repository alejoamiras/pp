// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { messageOf } from "../../data/errors"
import { LABELS } from "../../data/fixtures/seed"
import type { DataSource } from "../../data/source"
import { clickSignIn, renderApp, seededStore, signIn } from "../../test-utils/app"

afterEach(cleanup)

const step = () => within(screen.getByTestId("register-step"))
const registerButton = () => step().getByRole<HTMLButtonElement>("button", { name: "Register" })

/** The fixture session with its owner's ETH read through `read`, at `after` or else at block 5. */
const withBalance =
	(read: (after?: bigint) => Promise<bigint>) =>
	(s: DataSource): DataSource => ({
		...s,
		sessions: {
			...s.sessions,
			async open(a) {
				return { ...(await s.sessions.open(a)), ethBalance: async (after) => ({ wei: await read(after), at: after ?? 5n }) }
			},
		},
	})

function unregistered(patch?: (s: DataSource) => DataSource) {
	const app = renderApp(patch ? { patch } : {})
	app.control.unregisterOwner()
	return app
}

describe("the pool registration step", () => {
	test("is not offered to a registered owner", async () => {
		const { user } = renderApp()
		await signIn(user)
		expect(screen.queryByTestId("register-step")).toBeNull()
	})

	test("stands in for the notes until both keys are set, then shows them", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		expect((await screen.findByTestId("register-step")).dataset.next).toBe("setAuthPolicy")
		expect(screen.queryByText("Notes by label")).toBeNull()
		await user.click(registerButton())
		await screen.findByText("Notes by label")
		expect(control.state().sent.l1).toBe(2)
	})

	test("an owner this page registered, with no note yet, is told it is registered and how its first note is made", async () => {
		for (const operator of [false, true]) {
			const app = renderApp({
				store: seededStore((s) => {
					s.notes = []
					s.bridges = []
					if (operator) s.operator = true
				}),
			})
			app.control.unregisterOwner()
			await clickSignIn(app.user)
			await screen.findByTestId("register-step")
			await app.user.click(registerButton())
			await screen.findByText("No notes yet")
			screen.getByText(
				operator
					? "Your account is registered. Deposit through the pool app to create your first note."
					: "Your account is registered. Use Mint and deposit to create your first note.",
			)
			cleanup()
		}
	})

	test("an owner this page registered whose notes have all left the pool is not told of a first note", async () => {
		const app = renderApp({
			store: seededStore((s) => {
				s.notes = [{ commitment: 0x1001n, label: LABELS.bridgeable, value: 1n, status: "exited" }]
				s.bridges = []
			}),
		})
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		await app.user.click(registerButton())
		await screen.findByText(/^This app finds no notes for this account in this pool\./)
	})

	test("reads an owner with no ETH again at the app's poll, and a read that then fails leaves Register to the send", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		const reads: bigint[] = [0n, 0n]
		const app = renderApp({ poll: 6_000, patch: withBalance(async () => reads.shift() ?? Promise.reject(new Error("dropped"))) })
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await step().findByText(messageOf("REGISTER_NO_ETH"))
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		expect(reads).toEqual([])
		expect(registerButton().disabled).toBe(true)
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() => expect(registerButton().disabled).toBe(false), { timeout: 4_000 })
	})

	test("a run its first call left with no ETH names that call once, and no-ETH text outlives neither the balance nor a top-up", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		const held = { sent: () => 0, topped: false }
		const app = renderApp({ poll: 6_000, patch: withBalance(async () => (held.sent() === 0 || held.topped ? 10n ** 18n : 0n)) })
		held.sent = () => app.control.state().sent.l1
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		await app.user.click(registerButton())
		const failed = await screen.findByTestId("register-failed")
		expect(failed.dataset.code).toBe("REGISTER_NO_ETH")
		within(failed).getByText(/An earlier transaction of this registration mined, and its key was set/)
		await waitFor(() => expect(step().getAllByText(messageOf("REGISTER_NO_ETH"))).toHaveLength(1))
		held.topped = true
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(step().queryByText(messageOf("REGISTER_NO_ETH"))).toBeNull()
	})

	test("a refusal for no ETH stands against reads that may predate it, and gives way to ETH read from its block on", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		// At the latest block: the page's first read, the run's read of none, then a lagging backend's older answer.
		const latest = [10n ** 18n, 0n]
		const funded = { now: false }
		const read = async (after?: bigint) => (after === undefined ? (latest.shift() ?? 10n ** 18n) : funded.now ? 10n ** 18n : 0n)
		const app = renderApp({ poll: 6_000, patch: withBalance(read) })
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		await waitFor(() => expect(latest).toHaveLength(1))
		await app.user.click(registerButton())
		await waitFor(() => expect(registerButton().disabled).toBe(true))
		expect(step().getAllByText(messageOf("REGISTER_NO_ETH"))).toHaveLength(1)
		funded.now = true
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(screen.queryByTestId("register-failed")).toBeNull()
		expect(app.control.state().sent.l1).toBe(0)
	})

	test("says before any send that an owner with no ETH cannot pay for it, and sends nothing", async () => {
		const { user, control } = unregistered()
		control.unfundOwner()
		await clickSignIn(user)
		await step().findByText(messageOf("REGISTER_NO_ETH"))
		expect(registerButton().disabled).toBe(true)
		expect(control.state().sent.l1).toBe(0)
	})

	test("reads the wallet's no as a refusal that set nothing, and resumes from the chain", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "REJECTED")
		await user.click(registerButton())
		const failed = await screen.findByTestId("register-failed")
		expect(failed.dataset.code).toBe("WALLET_REJECTED")
		expect(failed.textContent).toContain(messageOf("WALLET_REJECTED"))
		expect(control.state().sent.l1).toBe(0)
		await user.click(registerButton())
		await screen.findByText("Notes by label")
		expect(control.state().sent.l1).toBe(2)
	})

	test("stays blocked after leaving Balances while the wallet holds the call, so a second run cannot start", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.hangNext("send")
		await user.click(registerButton())
		await user.click(screen.getByRole("button", { name: "Exits" }))
		await user.click(screen.getByRole("button", { name: "Balances" }))
		await waitFor(() => expect(registerButton().disabled).toBe(true))
		expect(step().getByText("Your Ethereum wallet has the registration.")).toBeTruthy()
	})

	test("reads the keystore again after a sign-out, never the answer from before it", async () => {
		const { user, control } = renderApp()
		await signIn(user)
		await user.click(screen.getByRole("button", { name: "Sign out" }))
		control.unregisterOwner()
		control.hangNext("register")
		await clickSignIn(user)
		await screen.findByText("Checking your pool registration…")
		expect(screen.queryByText("Notes by label")).toBeNull()
	})

	test("keeps an unconfirmed call's warning across a sign-out and back, since the call may still land", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "PENDING")
		await user.click(registerButton())
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("TX_UNCONFIRMED")
		await user.click(screen.getByRole("button", { name: "Sign out" }))
		await clickSignIn(user)
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("TX_UNCONFIRMED")
	})

	test("stays blocked across a sign-out and back while the wallet still holds the call", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.hangNext("send")
		await user.click(registerButton())
		await user.click(screen.getByRole("button", { name: "Sign out" }))
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		expect(registerButton().disabled).toBe(true)
		expect(step().getByText("Your Ethereum wallet has the registration.")).toBeTruthy()
	})

	test("keeps each account's keys apart", async () => {
		const { user, control } = unregistered()
		act(() => control.selectL1Account("sender"))
		await clickSignIn(user)
		await screen.findByText("No notes yet")
		expect(screen.queryByTestId("register-step")).toBeNull()
	})

	test("is closed while another account is selected, and sends nothing", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		act(() => control.selectL1Account("sender"))
		await waitFor(() => expect(registerButton().disabled).toBe(true))
		expect(step().getByText(messageOf("REGISTER_FROM_OWNER"))).toBeTruthy()
		expect(control.state().sent.l1).toBe(0)
	})

	test.each(["KEYSTORE_MISMATCH", "KEYS_REGISTERED_ELSEWHERE"] as const)(
		"a keystore read that ends %s says so with Try again, and stops a run with nothing sent",
		async (code) => {
			// The page asks a failed read once more after 1 s; fake time passes that wait instead of real time.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
			onTestFinished(() => void vi.useRealTimers())
			let reads = 0
			const { user, control } = unregistered((s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							registrationStep: (after) => {
								reads++
								return session.registrationStep(after)
							},
						}
					},
				},
			}))
			control.failNext("register", code)
			control.failNext("register", code)
			await clickSignIn(user)
			await waitFor(() => expect(reads).toBe(1))
			await act(async () => {})
			await act(() => vi.advanceTimersByTimeAsync(1_000))
			await screen.findByText("We could not read your pool registration")
			expect(reads).toBe(2)
			screen.getByText(messageOf(code))
			await user.click(screen.getByRole("button", { name: "Try again" }))
			await screen.findByTestId("register-step")
			control.failNext("register", code)
			await user.click(registerButton())
			const failed = await screen.findByTestId("register-failed")
			expect(failed.dataset.code).toBe(code)
			expect(failed.textContent).toBe(messageOf(code))
			expect(within(failed).queryByRole("button")).toBeNull()
			expect(control.state().sent.l1).toBe(0)
		},
	)

	test("a call the wallet replaced, whose key the chain still asks for, stops as replaced with the replacement's hash", async () => {
		const other = `0x${"ab".repeat(32)}` as const
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							registrationReceipt: async (h) => {
								const r = await session.registrationReceipt(h)
								return r && { ...r, hash: other }
							},
						}
					},
				},
			}),
		})
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		app.control.failNext("send", "REVERTED")
		await app.user.click(registerButton())
		const failed = await screen.findByTestId("register-failed")
		expect(failed.dataset.code).toBe("REGISTRATION_REPLACED")
		within(failed).getByText(messageOf("REGISTRATION_REPLACED"))
		expect(within(failed).getByTitle(other)).toBeTruthy()
		expect(within(failed).queryByRole("button", { name: "Check again" })).toBeNull()
		expect(registerButton().disabled).toBe(false)
	})

	test("a reverted call whose reads then fail keeps its unread stop and hash through the outage, and Check again reads from its block without sending", async () => {
		let down = false
		const afters: (bigint | undefined)[] = []
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							// From the run's read at its call's receipt block on, every read fails until the outage ends.
							registrationStep: (after) => {
								afters.push(after)
								if (after !== undefined && afters.filter((x) => x !== undefined).length === 1) down = true
								return down ? Promise.reject(new Error("the RPC dropped the read")) : session.registrationStep(after)
							},
							registrationReceipt: async (h) => {
								const r = await session.registrationReceipt(h)
								return r && { ...r, status: "reverted" as const }
							},
						}
					},
				},
			}),
		})
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		await app.user.click(registerButton())
		const stop = await screen.findByTestId("register-failed")
		expect(stop.dataset.code).toBe("REGISTRATION_UNREAD")
		const block = afters.find((x) => x !== undefined)
		expect(block).toBeDefined()
		// The refresh after the run fails too: the stop and its hash stay, beside the failed read.
		await screen.findByTestId("register-read-failed")
		within(screen.getByTestId("register-failed")).getByText(messageOf("REGISTRATION_UNREAD"))
		expect(within(screen.getByTestId("register-failed")).getByText(/^Transaction 0x/)).toBeTruthy()
		down = false
		const before = afters.length
		await app.user.click(within(screen.getByTestId("register-failed")).getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(screen.queryByTestId("register-read-failed")).toBeNull())
		expect(afters.slice(before)).toEqual([block])
		expect(app.control.state().sent.l1).toBe(1)
		// The next run's first read also goes no earlier than the stop's block.
		const run = afters.length
		await app.user.click(registerButton())
		await waitFor(() => expect(app.control.state().sent.l1).toBe(2))
		expect(afters[run]).toBe(block)
	})

	test("is closed with the chain's reason while the wallet is on another chain", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		act(() => control.setL1Chain(1))
		await waitFor(() => expect(registerButton().disabled).toBe(true))
		step().getByText(messageOf("CHAIN_MISMATCH"))
		act(() => control.setL1Chain(31337))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(control.state().sent.l1).toBe(0)
	})
})
