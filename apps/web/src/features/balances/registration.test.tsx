// @vitest-environment jsdom
import { focusManager, onlineManager, QueryClient, timeoutManager } from "@tanstack/react-query"
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { BridgeFailure, messageOf, ProviderError } from "../../data/errors"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import { FIXTURE_KEYSTORE } from "../../data/fixtures/session"
import type { DataSource } from "../../data/source"
import type { RegistrationStep } from "../../data/stack-types"
import { clickSignIn, connectAztec, renderApp, seededStore, signIn } from "../../test-utils/app"
import { READ_SENTENCES, REGISTER_MESSAGES } from "./Registration"
import { REGISTRATION_KEY } from "../../app/queries"

/** TanStack's timers of five minutes or more, as a query's end after its last observer leaves: run only by `timePasses`. */
const longTimers = new Map<number, () => void>()
let lastLong = 0
type TimerId = ReturnType<typeof setTimeout> | number
timeoutManager.setTimeoutProvider<TimerId>({
	setTimeout: (run: () => void, ms: number) => {
		if (ms < 300_000) return setTimeout(run, ms)
		longTimers.set(--lastLong, run)
		return lastLong
	},
	clearTimeout: (id: TimerId | undefined) => {
		if (typeof id !== "number" || !longTimers.delete(id)) clearTimeout(id)
	},
	setInterval: (run: () => void, ms: number) => setInterval(run, ms),
	clearInterval: (id: TimerId | undefined) => clearInterval(id),
})
const timePasses = () =>
	act(() => {
		const due = [...longTimers.values()]
		longTimers.clear()
		for (const run of due) run()
	})
// One hook, in this order: unmounting starts the queries' ends, which must not reach the next test.
afterEach(() => {
	cleanup()
	longTimers.clear()
})

const step = () => within(screen.getByTestId("register-step"))
const registerButton = () => step().getByRole<HTMLButtonElement>("button", { name: "Register" })
const UNDER_WAY = "A registration is under way; your Ethereum wallet asks before each transaction."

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

	// Fails if the end of a registration reads the posted lists or checks a label: a check under lists posted meanwhile
	// downloads them from the bot, which would tell whoever runs it when the registration ended.
	test("reads no list and checks no label when a registration ends", async () => {
		let reads = 0
		const counted = (s: DataSource): DataSource => ({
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
		})
		const { user } = unregistered(counted)
		await connectAztec(user)
		await screen.findAllByTestId("label-row")
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0))
		})
		const before = reads
		expect(before).toBeGreaterThan(0)
		await user.click(registerButton())
		await screen.findByText("Notes by label")
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0))
			await new Promise((r) => setTimeout(r, 0))
		})
		expect(reads).toBe(before)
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
		// A later Register that fails at its read replaces this stop, which names only a mined call: no-ETH text does not return.
		app.control.failNext("register", "RPC_FAILED")
		await app.user.click(registerButton())
		await waitFor(() => expect(screen.getByTestId("register-failed").dataset.code).toBe("RPC_FAILED"))
		expect(screen.queryByText(messageOf("REGISTER_NO_ETH"))).toBeNull()
	})

	test("a refusal for no ETH stands against reads that may predate it, and gives way to ETH read from its block on for good", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		// At the latest block: the page's first read, the run's read of none, then a lagging backend's older answer.
		const latest = [10n ** 18n, 0n]
		const funded = { now: false, down: false, failed: 0 }
		const read = async (after?: bigint) => {
			if (funded.down && after !== undefined) {
				funded.failed++
				throw new Error("the RPC dropped the read")
			}
			return after === undefined ? (latest.shift() ?? 10n ** 18n) : funded.now ? 10n ** 18n : 0n
		}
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
		// A balance read that fails since reads nothing newer than the top-up: the refusal stays answered.
		funded.down = true
		refocus()
		await waitFor(() => expect(funded.failed).toBeGreaterThanOrEqual(2), { timeout: 3_000 })
		await act(async () => {})
		expect(screen.queryByTestId("register-failed")).toBeNull()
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
		expect(failed.textContent).toContain("Your wallet declined this registration call, so it was not sent.")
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
		expect(step().getByText(UNDER_WAY)).toBeTruthy()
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
		expect(step().getByText(UNDER_WAY)).toBeTruthy()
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
		"a keystore read that ends %s says so at once with Try again, and stops a run with nothing sent",
		async (code) => {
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
			await clickSignIn(user)
			// A refusal is the chain's answer, so it is not asked again, and it is no failed read.
			await screen.findByText("This account cannot register from this page")
			expect(screen.queryByText("We could not read your pool registration")).toBeNull()
			expect(reads).toBe(1)
			screen.getByText(READ_SENTENCES[code] ?? messageOf(code))
			await user.click(screen.getByRole("button", { name: "Try again" }))
			await screen.findByTestId("register-step")
			// The run's read and the read after it both refuse: the refusal stands, said once, and nothing was sent.
			control.failNext("register", code)
			control.failNext("register", code)
			await user.click(registerButton())
			await screen.findByText("This account cannot register from this page")
			expect(screen.getAllByText(READ_SENTENCES[code] ?? messageOf(code))).toHaveLength(1)
			expect(screen.queryByTestId("register-failed")).toBeNull()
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

	/** The page reads a failed read once more after 1 s before it shows the failure. */
	const READ_RETRY_WAIT = 3_000

	/**
	 * The owner unregistered; from the run's send (`at: "send"`) or its call's receipt on, every read of the step fails
	 * with `failure` until `down` is cleared.
	 */
	function outageAfterCall(at: "send" | "receipt" = "receipt", failure: unknown = new Error("the RPC dropped the read")) {
		const net = { down: false }
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							registrationStep: (after) => (net.down ? Promise.reject(failure) : session.registrationStep(after)),
							sendRegistration: (call, handoff) => {
								if (at === "send") net.down = true
								return session.sendRegistration(call, handoff)
							},
							registrationReceipt: async (h) => {
								const r = await session.registrationReceipt(h)
								net.down = true
								return r
							},
						}
					},
				},
			}),
		})
		app.control.unregisterOwner()
		return { ...app, net }
	}

	test("a reverted call whose reads then fail keeps its stop and hash through the outage, holds Register, and Check again sends nothing", async () => {
		const app = outageAfterCall()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		app.control.failNext("send", "REVERTED")
		await app.user.click(registerButton())
		const stop = await screen.findByTestId("register-failed")
		expect(stop.dataset.code).toBe("REGISTRATION_UNREAD")
		// The refresh after the run fails too: the stop and its hash stay, beside the failed read, and nothing sends.
		await screen.findByTestId("register-read-failed", {}, { timeout: READ_RETRY_WAIT })
		within(screen.getByTestId("register-failed")).getByText(messageOf("REGISTRATION_UNREAD"))
		expect(within(screen.getByTestId("register-failed")).getByText(/^Transaction 0x/)).toBeTruthy()
		expect(registerButton().disabled).toBe(true)
		expect(step().getAllByRole("button", { name: "Check again" })).toHaveLength(1)
		app.net.down = false
		await app.user.click(step().getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(screen.queryByTestId("register-read-failed")).toBeNull())
		expect(registerButton().disabled).toBe(false)
		expect(app.control.state().sent.l1).toBe(1)
	})

	test("a failed re-read after a stop with no Check again of its own offers one, and holds Register", async () => {
		const { user, control, net } = outageAfterCall("send")
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "REJECTED")
		await user.click(registerButton())
		await screen.findByTestId("register-read-failed", {}, { timeout: READ_RETRY_WAIT })
		expect(registerButton().disabled).toBe(true)
		net.down = false
		await user.click(step().getByRole("button", { name: "Check again" }))
		await waitFor(() => expect(screen.queryByTestId("register-read-failed")).toBeNull())
		expect(registerButton().disabled).toBe(false)
	})

	test("a keystore refusal on a re-read replaces the step on screen, whatever the earlier read said", async () => {
		const { user, control } = outageAfterCall("send", new BridgeFailure("KEYS_REGISTERED_ELSEWHERE"))
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "REJECTED")
		await user.click(registerButton())
		await screen.findByText(messageOf("KEYS_REGISTERED_ELSEWHERE"), {}, { timeout: READ_RETRY_WAIT })
		expect(screen.queryByRole("button", { name: "Register" })).toBeNull()
	})

	test("a sign-out and back during the outage still shows the mined call's stop beside the failed read", async () => {
		const app = outageAfterCall()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		app.control.failNext("send", "REVERTED")
		await app.user.click(registerButton())
		await screen.findByTestId("register-read-failed", {}, { timeout: READ_RETRY_WAIT })
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		await clickSignIn(app.user)
		await screen.findByText("We could not read your pool registration", {}, { timeout: READ_RETRY_WAIT })
		const stop = await screen.findByTestId("register-failed")
		expect(stop.dataset.code).toBe("REGISTRATION_UNREAD")
		expect(within(stop).getByText(/^Transaction 0x/)).toBeTruthy()
	})

	test("after a stop, Register waits for a read of the step that starts after it, and names no count meanwhile", async () => {
		const net = { hold: false }
		let release = () => {}
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							registrationStep: (after) => {
								if (!net.hold) return session.registrationStep(after)
								// The run reads from its call's block and fails; the page's own read stays out until released.
								if (after !== undefined) return Promise.reject(new Error("the RPC dropped the read"))
								return new Promise((r) => {
									release = () => r(session.registrationStep(after))
								})
							},
							registrationReceipt: async (h) => {
								const r = await session.registrationReceipt(h)
								net.hold = true
								return r
							},
						}
					},
				},
			}),
		})
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		step().getByText(/up to two Ethereum transactions/)
		app.control.failNext("send", "REVERTED")
		await app.user.click(registerButton())
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("REGISTRATION_UNREAD")
		expect(registerButton().disabled).toBe(true)
		step().getByText(/the Ethereum transactions it still needs/)
		step().getByText(/When last read, the pool's keystore did not hold/)
		net.hold = false
		act(() => release())
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		step().getByText(/up to two Ethereum transactions/)
		expect(app.control.state().sent.l1).toBe(1)
	})

	test("a keystore refusal stands over the notes read before it, through a failed read, until a read answers", async () => {
		const { user, control } = renderApp()
		await signIn(user)
		await screen.findByText("Notes by label")
		control.failNext("register", "KEYS_REGISTERED_ELSEWHERE")
		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		onTestFinished(() => void focusManager.setFocused(undefined))
		await screen.findByText(messageOf("KEYS_REGISTERED_ELSEWHERE"))
		expect(screen.queryByText("Notes by label")).toBeNull()
		control.failNext("register", "RPC_FAILED")
		control.failNext("register", "RPC_FAILED")
		await user.click(screen.getByRole("button", { name: "Try again" }))
		await screen.findByText(/^Reading your registration again failed\./, {}, { timeout: READ_RETRY_WAIT })
		screen.getByText(messageOf("KEYS_REGISTERED_ELSEWHERE"))
		expect(screen.queryByText("Notes by label")).toBeNull()
		await user.click(screen.getByRole("button", { name: "Try again" }))
		await screen.findByText("Notes by label")
	})

	test("a sign-out and back during the outage keeps a lost call's warning, which has no hash, and offers Check again", async () => {
		const app = outageAfterCall("send")
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		app.control.failNext("send", "LOST")
		await app.user.click(registerButton())
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("UNCERTAIN")
		await screen.findByTestId("register-read-failed", {}, { timeout: READ_RETRY_WAIT })
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		await clickSignIn(app.user)
		await screen.findByText("We could not read your pool registration", {}, { timeout: READ_RETRY_WAIT })
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("UNCERTAIN")
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
		screen.getByRole("button", { name: "Check again" })
		// The read's own sentence says nothing of sends, beside a stop that says a call may be out.
		expect(screen.queryByText(messageOf("RPC_FAILED"))).toBeNull()
		screen.getByText(READ_SENTENCES.RPC_FAILED as string)
	})

	test.each(["RPC_FAILED", "RPC_INCONSISTENT", "DEPLOYMENT_MISMATCH", "KEYSTORE_MISMATCH"] as const)(
		"a gate read that fails or is refused with %s says it in the gate's own words, which say nothing of what was sent",
		async (code) => {
			const { user, control } = unregistered()
			control.failNext("register", code)
			control.failNext("register", code)
			await clickSignIn(user)
			const sentence = READ_SENTENCES[code] as string
			await screen.findByText(sentence, {}, { timeout: READ_RETRY_WAIT })
			expect(sentence).not.toMatch(/\bsen[dt]|nothing was/i)
			if (sentence !== messageOf(code)) expect(screen.queryByText(messageOf(code))).toBeNull()
		},
	)

	// Fails if a Register that sent nothing replaces an earlier run's stop for a call that may still be out: its warning
	// and hash would go, and Register would open with no warning.
	test("a Register that sends nothing after an unconfirmed call keeps that call's warning, hash and Check again", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "PENDING")
		await user.click(registerButton())
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("TX_UNCONFIRMED")
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		const sent = control.state().sent.l1
		control.failNext("register", "RPC_FAILED")
		await user.click(registerButton())
		const stop = within(await screen.findByTestId("register-failed"))
		await stop.findByText(/^Registering again sent nothing\./)
		expect(screen.getByTestId("register-failed").dataset.code).toBe("TX_UNCONFIRMED")
		stop.getByText(REGISTER_MESSAGES.TX_UNCONFIRMED as string)
		stop.getByText(/^Transaction 0x/)
		stop.getByRole("button", { name: "Check again" })
		expect(control.state().sent.l1).toBe(sent)
		// The gate's failed read shows the same stop: signed out and back while reads fail, the warning stays.
		await user.click(screen.getByRole("button", { name: "Sign out" }))
		control.failNext("register", "RPC_FAILED")
		control.failNext("register", "RPC_FAILED")
		await clickSignIn(user)
		await screen.findByText("We could not read your pool registration", {}, { timeout: READ_RETRY_WAIT })
		expect(screen.getByTestId("register-failed").dataset.code).toBe("TX_UNCONFIRMED")
		// The later run's line names the read's own failure, which the gate already says once.
		expect(screen.getAllByText(/A network request failed\./)).toHaveLength(1)
	})

	test("a keystore refusal read after a call mined says so once, beside that call, and nothing of what was sent", async () => {
		const app = outageAfterCall("receipt", new BridgeFailure("KEYSTORE_MISMATCH"))
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		app.control.failNext("send", "REVERTED")
		await app.user.click(registerButton())
		await screen.findByText("This account cannot register from this page", {}, { timeout: READ_RETRY_WAIT })
		const stop = await screen.findByTestId("register-failed")
		expect(within(stop).getByText(/^An earlier call of this registration mined on Ethereum/)).toBeTruthy()
		expect(screen.getAllByText(READ_SENTENCES.KEYSTORE_MISMATCH as string)).toHaveLength(1)
		expect(screen.queryByText(/nothing was sent|sent no further/)).toBeNull()
		screen.getByRole("button", { name: "Check again" })
	})

	test("a replacement the chain moved past is named as one, never as the transaction that set its key", async () => {
		const other = `0x${"cd".repeat(32)}` as const
		const armed = { next: () => {} }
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
								armed.next()
								return r && { ...r, hash: other }
							},
						}
					},
				},
			}),
		})
		armed.next = () => app.control.failNext("send", "REJECTED")
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		await app.user.click(registerButton())
		const stop = await screen.findByTestId("register-failed")
		expect(stop.dataset.code).toBe("WALLET_REJECTED")
		within(stop).getByText(/^Your wallet replaced an earlier call of this registration .* A later read found that call's key set\.$/)
		expect(within(stop).queryByText(/its key was set/)).toBeNull()
		// The keys are named apart from the count of calls still to send.
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		step().getByText(/Registering sends one more Ethereum transaction from that account, paid in its ETH\.$/)
	})

	test("a run's refusal yields to a read after it that offers the step, and Register opens", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("register", "KEYS_REGISTERED_ELSEWHERE")
		await user.click(registerButton())
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(screen.queryByTestId("register-failed")).toBeNull()
		expect(screen.queryByText(messageOf("KEYS_REGISTERED_ELSEWHERE"))).toBeNull()
		expect(control.state().sent.l1).toBe(0)
	})

	type Reads = (() => Promise<RegistrationStep>)[]

	/**
	 * The app with each step read taken from `script` while it holds one, and each registration call held until
	 * `answer()`, then failed with `failSend`'s error for the call it numbers, if any. `net.asked`: calls the wallet got.
	 */
	function scriptedReads(failSend?: (n: number, script: Reads) => Error | null) {
		const script: Reads = []
		const net = { asked: 0 }
		let answer = () => {}
		const wallet = new Promise<void>((r) => {
			answer = r
		})
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							// Offline, as in the browser, every read fails; online, the script answers first.
							registrationStep: (after) =>
								onlineManager.isOnline()
									? (script.shift() ?? (() => session.registrationStep(after)))()
									: Promise.reject(new BridgeFailure("RPC_FAILED")),
							sendRegistration: async (call, handoff) => {
								const n = ++net.asked
								await wallet
								const err = failSend?.(n, script) ?? null
								if (err) throw err
								return session.sendRegistration(call, handoff)
							},
						}
					},
				},
			}),
		})
		app.control.unregisterOwner()
		return { ...app, script, answer, net }
	}

	/** A read that answers `value` only once `land()` runs. */
	function held(value: RegistrationStep) {
		let land = () => {}
		const read = () =>
			new Promise<RegistrationStep>((r) => {
				land = () => r(value)
			})
		return { read, land: () => land() }
	}

	const never = () => new Promise<never>(() => {})

	function refocus() {
		act(() => {
			focusManager.setFocused(false)
			focusManager.setFocused(true)
		})
		onTestFinished(() => void focusManager.setFocused(undefined))
	}

	/** Lets a run that has its last answer settle, and whatever its settling starts. */
	const settled = () => act(() => new Promise((r) => setTimeout(r, 50)))

	const REFUSED = "This account cannot register from this page"

	test("a run's refusal stands over a registered answer read during it, through a failed read after it", async () => {
		const { user, script, answer } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		// While the wallet holds the call, a read on focus answers registered.
		script.push(async () => ({ status: "registered" }))
		refocus()
		await screen.findByText("Notes by label")
		const fail = () => Promise.reject(new BridgeFailure("RPC_FAILED"))
		script.push(() => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")), fail, fail)
		answer()
		await screen.findByText(REFUSED, {}, { timeout: READ_RETRY_WAIT })
		await screen.findByText(/^Reading your registration again failed\./, {}, { timeout: READ_RETRY_WAIT })
		expect(screen.queryByText("Notes by label")).toBeNull()
	})

	// Fails if a run hands its call to the wallet over a refusal read after its own: the call may set a key another
	// client registered.
	test("a run's call stops before the wallet once a read started after the run's own read refuses", async () => {
		const { user, script, answer, control } = scriptedReads()
		answer()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		const call = { function: "setViewingKey", from: ACCOUNTS.owner, to: FIXTURE_KEYSTORE, data: "0x7a1e0002", value: 0n } as const
		const run = held({ status: "send", call })
		script.push(run.read, () => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")))
		await user.click(registerButton())
		await waitFor(() => expect(script).toHaveLength(1))
		refocus()
		await screen.findByText(REFUSED)
		script.push(never)
		act(() => run.land())
		await settled()
		expect(control.state().sent.l1).toBe(0)
		screen.getByText(REFUSED)
	})

	// Fails if the page reads a call stopped at the handoff as the wallet's no: the wallet was never asked.
	test("a second call stopped before the wallet after the first mined names no wallet refusal", async () => {
		const { user, script, answer, net, control } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await waitFor(() => expect(net.asked).toBe(1))
		const call = { function: "setViewingKey", from: ACCOUNTS.owner, to: FIXTURE_KEYSTORE, data: "0x7a1e0002", value: 0n } as const
		const run = held({ status: "send", call })
		script.push(run.read)
		answer()
		await waitFor(() => expect(script).toHaveLength(0))
		const refuse = () => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE"))
		script.push(refuse)
		refocus()
		await screen.findByText(REFUSED)
		script.push(refuse)
		act(() => run.land())
		await waitFor(() => expect(net.asked).toBe(2))
		await settled()
		expect(control.state().sent.l1).toBe(1)
		expect(screen.queryByText(/declined/)).toBeNull()
		expect(screen.getByTestId("register-failed").dataset.code).toBe("KEYS_REGISTERED_ELSEWHERE")
		// A later read that offers the call again shows the step with no stop of the wallet's.
		script.push(async () => ({ status: "send", call }))
		refocus()
		await screen.findByTestId("register-step")
		expect(screen.queryByText(/declined/)).toBeNull()
	})

	// Fails if the handoff stops a call for a refusal whose read started before the run's own read, which is newer and
	// asked for the call.
	test("a refusal from a read started before the run's own does not stop its call", async () => {
		const { user, script, answer, control } = scriptedReads()
		answer()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		let refuse = () => {}
		script.push(
			() =>
				new Promise<never>((_, reject) => {
					refuse = () => reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE"))
				}),
		)
		refocus()
		await waitFor(() => expect(script).toHaveLength(0))
		const call = { function: "setAuthPolicy", from: ACCOUNTS.owner, to: FIXTURE_KEYSTORE, data: "0x7a1e0001", value: 0n } as const
		const run = held({ status: "send", call })
		script.push(run.read)
		await user.click(registerButton())
		await waitFor(() => expect(script).toHaveLength(0))
		act(() => refuse())
		await screen.findByText(REFUSED)
		act(() => run.land())
		await waitFor(() => expect(control.state().sent.l1).toBeGreaterThan(0))
	})

	// Fails if a revert, whose next read already asked for the call again, stands over a later Register's own stop: only
	// a stop about a call still unresolved stays when a later run sends nothing.
	test("a reverted call's stop gives way to the next Register's, which failed at its read", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "REVERTED")
		await user.click(registerButton())
		await waitFor(() => expect(step().getByTestId("register-failed").dataset.code).toBe("REVERTED"))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		control.failNext("register", "RPC_FAILED")
		await user.click(registerButton())
		await waitFor(() => expect(step().getByTestId("register-failed").dataset.code).toBe("RPC_FAILED"))
		expect(screen.queryByText(/^Registering again sent nothing/)).toBeNull()
	})

	// Fails if a later Register that fails at its read leaves standing a keystore refusal a later read answered: while
	// the step is read again, the refusal's sentence would come back beside the call that mined.
	test("a keystore refusal after a mined call, answered by a later read, does not come back when the next Register fails at its read", async () => {
		const { user, script, answer, net } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await waitFor(() => expect(net.asked).toBe(1))
		script.push(() => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")))
		answer()
		await waitFor(() => expect(step().getByTestId("register-failed").dataset.code).toBe("KEYS_REGISTERED_ELSEWHERE"))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(screen.queryByText(messageOf("KEYS_REGISTERED_ELSEWHERE"))).toBeNull()
		script.push(() => Promise.reject(new BridgeFailure("RPC_FAILED")), never)
		await user.click(registerButton())
		await waitFor(() => expect(step().getByTestId("register-failed").dataset.code).toBe("RPC_FAILED"))
		expect(screen.queryByText(messageOf("KEYS_REGISTERED_ELSEWHERE"))).toBeNull()
	})

	// Fails if the gate's failed read repeats the network sentence that a later run's line beside the stop already says.
	test("a failed read under the keystore's refusal says it failed too when the later run's line names that failure", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "PENDING")
		await user.click(registerButton())
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		control.failNext("register", "RPC_FAILED")
		await user.click(registerButton())
		await screen.findByText(/^Registering again sent nothing\./)
		control.failNext("register", "KEYSTORE_MISMATCH")
		await user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText(REFUSED)
		control.failNext("register", "RPC_FAILED")
		control.failNext("register", "RPC_FAILED")
		await user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText("Reading your registration again failed too.", {}, { timeout: READ_RETRY_WAIT })
		expect(screen.getAllByText(/A network request failed\./)).toHaveLength(1)
	})

	// Fails if a mined call's stop, kept beside a later Register that sent nothing, says the keystore does not show
	// that call while the step read since shows its key set.
	test("a mined call whose read failed, kept beside a later Register that sent nothing, claims nothing of the keystore now", async () => {
		const { user, script, answer, net } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await waitFor(() => expect(net.asked).toBe(1))
		script.push(() => Promise.reject(new BridgeFailure("RPC_FAILED")))
		answer()
		await waitFor(() => expect(step().getByTestId("register-failed").dataset.code).toBe("MINED_UNREAD"))
		await waitFor(() => expect(screen.getByTestId("register-step").dataset.next).toBe("setViewingKey"))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		script.push(() => Promise.reject(new BridgeFailure("RPC_FAILED")), never)
		await user.click(registerButton())
		const stop = within(await screen.findByTestId("register-failed"))
		await stop.findByText(/^Registering again sent nothing\./)
		expect(screen.getByTestId("register-failed").dataset.code).toBe("MINED_UNREAD")
		expect(screen.getByTestId("register-step").dataset.next).toBe("setViewingKey")
		stop.getByText(/^Transaction 0x/)
		stop.getByText("The registration mined, but the page's next read of the keystore did not show it. Wait a moment, then check again.")
		expect(net.asked).toBe(1)
	})

	// Fails if the gate's refusal shows a later run's no-ETH line beside an unconfirmed call after a balance read
	// since answered it, which the step itself no longer shows.
	test("a later run's no-ETH line gives way to a top-up under the keystore's refusal, even when its balance read there fails", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		const funds = { wei: 10n ** 18n, down: false, failed: 0 }
		const read = async () => {
			if (!funds.down) return funds.wei
			funds.failed++
			throw new Error("the RPC dropped the read")
		}
		const app = renderApp({ poll: 6_000, patch: withBalance(read) })
		app.control.unregisterOwner()
		await clickSignIn(app.user)
		await screen.findByTestId("register-step")
		app.control.failNext("send", "PENDING")
		await app.user.click(registerButton())
		await waitFor(() => expect(step().getByTestId("register-failed").dataset.code).toBe("TX_UNCONFIRMED"))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		const sent = app.control.state().sent.l1
		funds.wei = 0n
		await app.user.click(registerButton())
		await waitFor(() => expect(registerButton().disabled).toBe(true))
		await waitFor(() => expect(step().getAllByText(messageOf("REGISTER_NO_ETH"))).toHaveLength(1))
		expect(screen.getByTestId("register-failed").dataset.code).toBe("TX_UNCONFIRMED")
		funds.wei = 10n ** 18n
		await act(() => vi.advanceTimersByTimeAsync(6_000))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(document.body.textContent).not.toContain(messageOf("REGISTER_NO_ETH"))
		// The callout reads the balance again as it shows, and that read fails.
		funds.down = true
		app.control.failNext("register", "KEYSTORE_MISMATCH")
		await app.user.click(within(screen.getByTestId("register-failed")).getByRole("button", { name: "Check again" }))
		await screen.findByText(REFUSED)
		await waitFor(() => expect(funds.failed).toBeGreaterThanOrEqual(2), { timeout: 3_000 })
		await act(async () => {})
		expect(screen.getByTestId("register-failed").dataset.code).toBe("TX_UNCONFIRMED")
		expect(document.body.textContent).not.toContain(messageOf("REGISTER_NO_ETH"))
		expect(app.control.state().sent.l1).toBe(sent)
	})

	// Fails if the gate's refusal shows a later run's keystore refusal beside an unconfirmed call that this newer read
	// answers.
	test("a later run's keystore refusal gives way to the gate's newer one beside an unconfirmed call", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "PENDING")
		await user.click(registerButton())
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		const sent = control.state().sent.l1
		control.failNext("register", "KEYS_REGISTERED_ELSEWHERE")
		await user.click(registerButton())
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(screen.getByTestId("register-failed").dataset.code).toBe("TX_UNCONFIRMED")
		control.failNext("register", "KEYSTORE_MISMATCH")
		await user.click(within(screen.getByTestId("register-failed")).getByRole("button", { name: "Check again" }))
		await screen.findByText(REFUSED)
		expect(screen.getByTestId("register-failed").dataset.code).toBe("TX_UNCONFIRMED")
		expect(document.body.textContent).not.toContain(messageOf("KEYS_REGISTERED_ELSEWHERE"))
		expect(control.state().sent.l1).toBe(sent)
	})

	// Fails if a second click before the page renders the first run starts another run.
	test("two clicks on Register before it renders busy start one run", async () => {
		const { user, net } = scriptedReads()
		await clickSignIn(user)
		const button = await waitFor(() => registerButton())
		act(() => {
			button.click()
			button.click()
		})
		await waitFor(() => expect(net.asked).toBe(1))
		await settled()
		expect(net.asked).toBe(1)
	})

	test("a run's answer yields to a read started after the run's own read", async () => {
		const { user, script, answer } = scriptedReads()
		answer()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		// The run's only read answers registered, and stays out until a read on focus, started after it, refuses.
		const run = held({ status: "registered" })
		script.push(run.read, () => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")))
		await user.click(registerButton())
		await waitFor(() => expect(script).toHaveLength(1))
		refocus()
		await screen.findByText(REFUSED)
		script.push(never)
		act(() => run.land())
		await waitFor(() => expect(script).toHaveLength(0))
		await settled()
		screen.getByText(REFUSED)
		expect(screen.queryByText("Notes by label")).toBeNull()
	})

	test("a run's answer stands over a read from before it that lands once Balances is left", async () => {
		const { user, script, answer, net } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await waitFor(() => expect(net.asked).toBe(1))
		// While the wallet holds the call, a read on focus stays out past leaving Balances.
		const old = held({ status: "registered" })
		script.push(old.read)
		refocus()
		await waitFor(() => expect(script).toHaveLength(0))
		await user.click(screen.getByRole("button", { name: "Exits" }))
		script.push(() => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")))
		answer()
		await waitFor(() => expect(script).toHaveLength(0))
		await settled()
		act(() => old.land())
		script.push(never)
		await user.click(screen.getByRole("button", { name: "Balances" }))
		await screen.findByText(REFUSED)
		expect(screen.queryByText("Notes by label")).toBeNull()
	})

	// Fails if a run's answer older than the step on screen clears a later read's failure: a cache write the newer
	// answer outranks still counts as a read that landed.
	test("a run's answer from before the read on screen leaves a later read's failure said", async () => {
		const { user, script, answer } = scriptedReads()
		answer()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		const run = held({ status: "registered" })
		script.push(run.read, () => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")))
		await user.click(registerButton())
		await waitFor(() => expect(script).toHaveLength(1))
		refocus()
		await screen.findByText(REFUSED)
		const fail = () => Promise.reject(new BridgeFailure("RPC_FAILED"))
		script.push(fail, fail)
		refocus()
		await screen.findByText(/^Reading your registration again failed\./, {}, { timeout: READ_RETRY_WAIT })
		script.push(never)
		act(() => run.land())
		await waitFor(() => expect(script).toHaveLength(0))
		await settled()
		screen.getByText(REFUSED)
		screen.getByText(/^Reading your registration again failed\./)
	})

	// Fails if a read that failed before a run's own read is said beside the run's answer, as if it came after it.
	test("a read's failure from before a run's own read is not said beside the run's answer", async () => {
		const { user, script, answer, net } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await waitFor(() => expect(net.asked).toBe(1))
		const fail = () => Promise.reject(new BridgeFailure("RPC_FAILED"))
		script.push(fail, fail)
		refocus()
		await screen.findByText(/^Reading your registration again failed\./, {}, { timeout: READ_RETRY_WAIT })
		script.push(() => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")), never)
		answer()
		await screen.findByText(REFUSED)
		await settled()
		expect(screen.queryByText(/^Reading your registration again failed/)).toBeNull()
	})

	test("a keystore refusal after an earlier run of this page sent a call says nothing of what was sent", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.failNext("send", "REVERTED")
		await user.click(registerButton())
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("REVERTED")
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		// The next run's own read and the read after it both refuse; that run sent nothing, the one before did.
		control.failNext("register", "KEYSTORE_MISMATCH")
		control.failNext("register", "KEYSTORE_MISMATCH")
		await user.click(registerButton())
		await screen.findByText(REFUSED)
		expect(screen.queryByText(/nothing was sent/)).toBeNull()
		screen.getByText(READ_SENTENCES.KEYSTORE_MISMATCH as string)
	})

	test("a keystore refusal read while a run's call is with the wallet says nothing of what was sent", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		control.hangNext("send")
		await user.click(registerButton())
		await settled()
		control.failNext("register", "KEYSTORE_MISMATCH")
		refocus()
		await screen.findByText(REFUSED)
		expect(screen.queryByText(/nothing was sent/)).toBeNull()
		screen.getByText(READ_SENTENCES.KEYSTORE_MISMATCH as string)
	})

	test("a run's answer read before a sign-out is not shown after signing back in", async () => {
		const { user, script, answer } = scriptedReads()
		answer()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		// The run's read is out across the sign-out, which drops the step it was read for, and answers after it.
		const run = held({ status: "registered" })
		script.push(run.read)
		await user.click(registerButton())
		await waitFor(() => expect(script).toHaveLength(0))
		await user.click(screen.getByRole("button", { name: "Sign out" }))
		act(() => run.land())
		await settled()
		script.push(never)
		await clickSignIn(user)
		await screen.findByText("Checking your pool registration…")
		expect(screen.queryByText("Notes by label")).toBeNull()
	})

	// Fails if the step's query ends once Balances has been left for five minutes while a run's call is out: the run,
	// settling after Balances shows again, then has no query of its own to answer into, and a read from before it stands.
	test("a run's refusal stands over a read from before it after Balances is left for over five minutes", async () => {
		const { user, script, answer, net } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await waitFor(() => expect(net.asked).toBe(1))
		await user.click(screen.getByRole("button", { name: "Exits" }))
		timePasses()
		// Back before the run settles, a read answers registered.
		script.push(async () => ({ status: "registered" }))
		await user.click(screen.getByRole("button", { name: "Balances" }))
		await screen.findByText("Notes by label")
		const fail = () => Promise.reject(new BridgeFailure("RPC_FAILED"))
		script.push(() => Promise.reject(new BridgeFailure("KEYS_REGISTERED_ELSEWHERE")), fail, fail)
		answer()
		await screen.findByText(REFUSED, {}, { timeout: READ_RETRY_WAIT })
		expect(screen.queryByText("Notes by label")).toBeNull()
	})

	// Fails if the offline sentence follows the paused read alone: a retry also pauses while the tab is hidden, online.
	test("a read after a run paused while online keeps the reading reason", async () => {
		const { user, script } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		const fail = () => Promise.reject(new BridgeFailure("RPC_FAILED"))
		// The run's read, then the read after it, which waits a second before its retry.
		script.push(fail, fail)
		await user.click(registerButton())
		await screen.findByTestId("register-failed")
		act(() => focusManager.setFocused(false))
		onTestFinished(() => void focusManager.setFocused(undefined))
		await act(() => new Promise((r) => setTimeout(r, 1_500)))
		expect(step().queryByText("You are offline. The page reads your registration again once you are back online.")).toBeNull()
		step().getByText("Reading your registration again first.")
		onTestFinished(() => onlineManager.setOnline(true))
		act(() => onlineManager.setOnline(false))
		step().getByText("You are offline. The page reads your registration again once you are back online.")
	})

	// Fails if the step says the wallet has the registration while the run still reads, before any wallet is asked.
	test("a run whose first read is out says it is under way, and no wallet is asked yet", async () => {
		const { user, script, net } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		script.push(never)
		await user.click(registerButton())
		await step().findByText(UNDER_WAY)
		expect([registerButton().disabled, net.asked]).toEqual([true, 0])
	})

	// Fails if a run clicked offline waits for the network: the page then says the wallet has the registration while
	// nothing asked it, and the network's return opens the wallet with no click.
	test("a run clicked offline stops at its first read, and the network's return opens no wallet", async () => {
		const { user, net } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		act(() => onlineManager.setOnline(false))
		onTestFinished(() => onlineManager.setOnline(true))
		await user.click(registerButton())
		const stop = await screen.findByTestId("register-failed")
		expect([stop.dataset.code, stop.textContent]).toEqual(["RPC_FAILED", messageOf("RPC_FAILED")])
		expect(step().queryByText(UNDER_WAY)).toBeNull()
		await step().findByText("You are offline. The page reads your registration again once you are back online.")
		expect(registerButton().disabled).toBe(true)
		act(() => onlineManager.setOnline(true))
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		await settled()
		expect(net.asked).toBe(0)
	})

	// Fails if the step's query outlives Balances when no run is out: back after five minutes, the page shows its
	// answer from before as if just read, rather than reading the step anew.
	test("after Balances is left for over five minutes with no run out, the step is read anew on return", async () => {
		const { user, script } = scriptedReads()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(screen.getByRole("button", { name: "Exits" }))
		timePasses()
		script.push(never)
		await user.click(screen.getByRole("button", { name: "Balances" }))
		await screen.findByText("Checking your pool registration…")
		expect(screen.queryByTestId("register-step")).toBeNull()
	})

	// Fails if a settled run keeps the step's query it read for, and with it a query a sign-out has dropped.
	test("a settled run holds no query of the step", async () => {
		const clients: QueryClient[] = []
		const mount = QueryClient.prototype.mount
		const spy = vi.spyOn(QueryClient.prototype, "mount").mockImplementation(function (this: QueryClient) {
			clients.push(this)
			mount.call(this)
		})
		onTestFinished(() => spy.mockRestore())
		const { user, answer } = scriptedReads()
		answer()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await screen.findByText("Notes by label")
		await settled()
		const runs =
			clients
				.at(-1)
				?.getMutationCache()
				.findAll({ mutationKey: [REGISTRATION_KEY, "run"] }) ?? []
		expect(runs.map((m) => m.state.status)).toEqual(["success"])
		const variables = runs.map((m) => Object.entries(m.state.variables as object))
		expect(variables.map((v) => v.map(([k, n]) => [k, typeof n]).sort())).toEqual([
			[
				["after", "number"],
				["decided", "number"],
			],
		])
	})

	test("a run's stop and a failed read beside the keystore's refusal, with one cause, say it once", async () => {
		const { user, script, answer } = scriptedReads((n, reads) => {
			if (n !== 2) return null
			// The second call fails before the wallet is asked; the read after the run refuses.
			reads.push(() => Promise.reject(new BridgeFailure("KEYSTORE_MISMATCH")))
			return new BridgeFailure("RPC_FAILED")
		})
		answer()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		await user.click(registerButton())
		await screen.findByText(READ_SENTENCES.KEYSTORE_MISMATCH as string)
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("RPC_FAILED")
		const fail = () => Promise.reject(new BridgeFailure("RPC_FAILED"))
		script.push(fail, fail)
		await user.click(screen.getByRole("button", { name: "Check again" }))
		await screen.findByText(/^Reading your registration again failed/, {}, { timeout: READ_RETRY_WAIT })
		expect(screen.getAllByText(messageOf("RPC_FAILED"), { exact: false })).toHaveLength(1)
	})

	test("a run that registered shows the notes at once, before the read after it lands", async () => {
		const net = { hold: false, receipts: 0 }
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							// The run reads from its calls' blocks; the page's own reads stay out once both calls mined.
							registrationStep: (after) =>
								net.hold && after === undefined ? new Promise<never>(() => {}) : session.registrationStep(after),
							registrationReceipt: async (h) => {
								const r = await session.registrationReceipt(h)
								if (++net.receipts === 2) net.hold = true
								return r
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
		await screen.findByText("Notes by label")
		expect(screen.queryByTestId("register-step")).toBeNull()
	})

	/**
	 * A sign-out and back while the wallet holds the call: the new session's first read is out when the run settles, and
	 * lands after it with an answer from before it. `then` is what the reads started after the settle do.
	 */
	async function signedBackDuringPrompt(then: "answers" | "fails") {
		const net = { hold: false, fail: false, reads: 0 }
		let land = () => {}
		let decline = () => {}
		const declined = new Promise<void>((r) => {
			decline = r
		})
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						return {
							...session,
							registrationStep: (after) => {
								net.reads++
								if (net.fail) return Promise.reject(new BridgeFailure("RPC_FAILED"))
								if (!net.hold) return session.registrationStep(after)
								net.hold = false
								return new Promise((r) => {
									land = () => r({ status: "registered" })
								})
							},
							sendRegistration: async () => {
								await declined
								throw new ProviderError(4001, "User rejected the request.")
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
		await app.user.click(screen.getByRole("button", { name: "Sign out" }))
		net.hold = true
		await clickSignIn(app.user)
		await screen.findByText("Checking your pool registration…")
		const before = net.reads
		net.fail = then === "fails"
		decline()
		await act(async () => {})
		act(() => land())
		return { ...app, net, before }
	}

	test("a run that settles while a read from before it is out drops that read for one started after it", async () => {
		const { net, before } = await signedBackDuringPrompt("answers")
		expect((await screen.findByTestId("register-failed")).dataset.code).toBe("WALLET_REJECTED")
		await waitFor(() => expect(registerButton().disabled).toBe(false))
		expect(screen.queryByText("Notes by label")).toBeNull()
		expect(net.reads).toBe(before + 1)
		await act(() => new Promise((r) => setTimeout(r, 1_500)))
		expect(net.reads).toBe(before + 1)
	})

	test("that read, when it fails, is asked once more, then waits for Try again", async () => {
		const { net, before } = await signedBackDuringPrompt("fails")
		await screen.findByText("We could not read your pool registration", {}, { timeout: READ_RETRY_WAIT })
		// The page asks a failed read once more after 1 s; past that, nothing reads until Try again.
		expect(net.reads).toBe(before + 2)
		await act(() => new Promise((r) => setTimeout(r, 2_500)))
		expect(net.reads).toBe(before + 2)
		expect(screen.queryByText("Notes by label")).toBeNull()
		screen.getByRole("button", { name: "Try again" })
	})

	test("a run's read and the read after it failing alike say so once", async () => {
		const { user, control } = unregistered()
		await clickSignIn(user)
		await screen.findByTestId("register-step")
		for (let i = 0; i < 3; i++) control.failNext("register", "RPC_FAILED")
		await user.click(registerButton())
		await screen.findByTestId("register-read-failed", {}, { timeout: READ_RETRY_WAIT })
		expect(screen.getAllByText(messageOf("RPC_FAILED"), { exact: false })).toHaveLength(1)
		within(screen.getByTestId("register-read-failed")).getByText("Reading your registration again failed too.")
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
