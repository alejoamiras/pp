// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { type Address, getAddress } from "viem"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import type { ExitStatus, ExitTicket } from "../../data/stack-types"
import { BridgeFailure, messageOf, ProviderError } from "../../data/errors"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import type { ExitPort, ExitView } from "../../data/ports"
import { renderApp, signIn } from "../../test-utils/app"

afterEach(cleanup)

type User = ReturnType<typeof renderApp>["user"]

const review = () => within(screen.getByTestId("collect-review"))

/** Opens the collect's review and confirms it. */
async function confirmCollect(user: User, button?: HTMLElement): Promise<void> {
	await user.click(button ?? (await screen.findByRole("button", { name: "Collect on Ethereum" })))
	await screen.findByTestId("collect-review")
	await user.click(review().getByRole("button", { name: "Collect" }))
}

const L2_TX = `0x${"ab".repeat(32)}` as const
const L1_TX = `0x${"cd".repeat(32)}` as const
const L1_TX_2 = `0x${"ce".repeat(32)}` as const

/**
 * An exits port over whole views, read again at each call: the list gives each view's row, and a
 * status read finds its exit's status in a fresh read of its payee's views.
 */
function withViews(p: { tickets(payee: Address): Promise<ExitView[]>; settle: ExitPort["settle"] }): ExitPort {
	const same = (a: ExitTicket, b: ExitTicket) => a.l2TxHash === b.l2TxHash && a.messageIndexInTx === b.messageIndexInTx
	return {
		tickets: async (payee) =>
			(await p.tickets(payee)).map(({ key, ticket }) => {
				const { l2TxHash: _, messageIndexInTx: __, ...body } = ticket
				return { key, body, ticket }
			}),
		status: async (t) => {
			const v = (await p.tickets(t.payee)).find((v) => same(v.ticket, t))
			if (v === undefined) throw new Error("no such exit")
			return v.status
		},
		settle: p.settle,
		forget: () => {},
	}
}

/** One ready public exit to the owner. */
const oneReady = (d: { id: string; token: ExitTicket["token"] }): ExitView[] => [
	{
		key: { deployment: d.id, l2TxHash: L2_TX, messageIndexInTx: 0 },
		ticket: { kind: "public", token: d.token, payee: ACCOUNTS.owner, amount: 1n, l2TxHash: L2_TX, messageIndexInTx: 0 },
		status: "ready",
	},
]

describe("exits", () => {
	test("two identical exits, one settled, are two rows; a ready one collects after a declined try; a proving one offers nothing", async () => {
		let settled = false
		let declines = 1
		const views = (deployment: string, token: ExitTicket["token"]): ExitView[] => {
			const ticket = (i: number): ExitTicket => ({
				kind: "ragequit",
				token,
				payee: ACCOUNTS.owner,
				amount: 25_000_000n,
				label: LABELS.active,
				l2TxHash: L2_TX,
				messageIndexInTx: i,
			})
			const status: ExitStatus[] = ["settled", settled ? "settled" : "ready", "proving"]
			return status.map((s, i) => ({ key: { deployment, l2TxHash: L2_TX, messageIndexInTx: i }, ticket: ticket(i), status: s }))
		}
		const settle = vi.fn(async () => {
			if (declines-- > 0) throw new ProviderError(4001, "User rejected the request.")
			settled = true
			return L2_TX
		})
		const app = renderApp({
			patch: (s) => ({ ...s, exits: withViews({ tickets: async () => views(s.deployment.id, s.deployment.token), settle }) }),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const statuses = () => screen.getAllByTestId("exit-row").map((r) => r.dataset.status)
		await waitFor(() => expect(statuses()).toEqual(["settled", "ready", "proving"]))
		const [, ready, proving] = screen.getAllByTestId("exit-row") as HTMLElement[]
		expect(within(proving as HTMLElement).queryByRole("button", { name: "Collect on Ethereum" })).toBeNull()

		await confirmCollect(app.user, within(ready as HTMLElement).getByRole("button", { name: "Collect on Ethereum" }))
		await screen.findByText(messageOf("WALLET_REJECTED"))
		await confirmCollect(
			app.user,
			within(screen.getAllByTestId("exit-row")[1] as HTMLElement).getByRole("button", { name: "Collect on Ethereum" }),
		)
		await waitFor(() => expect(statuses()).toEqual(["settled", "settled", "proving"]))
		expect(settle).toHaveBeenCalledTimes(2)
	})

	test.each([
		["UNCERTAIN", undefined, "Not confirmed", /could not confirm whether your collect went out\. Refresh before collecting again/],
		["UNCERTAIN", L1_TX, "Not confirmed", /from another account it also shows that account next to the payee/],
		["RPC_INCONSISTENT", L1_TX, "Not confirmed", /inconsistent answers/],
		["RPC_FAILED", undefined, "Not collected", /^A network request failed\. Try again\.$/],
		["REVERTED", L1_TX, "Not collected", /reverted on Ethereum and paid nothing/],
	] as const)(
		"a collect that ends %s with hash %s is titled %s, keeps its hash and is worded for the exit",
		async (code, l1TxHash, title, sentence) => {
			const app = renderApp({
				patch: (s) => ({
					...s,
					exits: withViews({
						tickets: async () => oneReady(s.deployment),
						settle: async () => {
							throw new BridgeFailure(code, l1TxHash ? { l1TxHash } : {})
						},
					}),
				}),
			})
			await app.user.click(screen.getByRole("button", { name: "Exits" }))
			await confirmCollect(app.user)
			const alert = within(await screen.findByRole("alert"))
			alert.getByText(title)
			alert.getByText(sentence)
			expect(alert.queryByTitle(L1_TX) !== null).toBe(l1TxHash !== undefined)
		},
	)

	test("a declined retry keeps every earlier unread collect on the row and says so in the review", async () => {
		const outcomes = [
			new BridgeFailure("UNCERTAIN", { l1TxHash: L1_TX }),
			new BridgeFailure("UNCERTAIN", { l1TxHash: L1_TX_2 }),
			new ProviderError(4001, "User rejected the request."),
		]
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => oneReady(s.deployment),
					settle: async () => {
						throw outcomes.shift()
					},
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await confirmCollect(app.user)
		await within(await screen.findByRole("alert")).findByTitle(L1_TX)
		await app.user.click(screen.getByRole("button", { name: "Collect on Ethereum" }))
		review().getByText("An earlier collect may still pay this out")
		await app.user.click(review().getByRole("button", { name: "Collect" }))
		await within(await screen.findByRole("alert")).findByTitle(L1_TX_2)
		await app.user.click(screen.getByRole("button", { name: "Collect on Ethereum" }))
		review().getByTitle(L1_TX)
		review().getByTitle(L1_TX_2)
		await app.user.click(review().getByRole("button", { name: "Collect" }))
		const alert = within(await screen.findByRole("alert"))
		await alert.findByText(messageOf("WALLET_REJECTED"))
		alert.getByText("Not confirmed")
		alert.getByTitle(L1_TX)
		alert.getByTitle(L1_TX_2)
	})

	test("a retry naming the same transaction in other letter case lists it once", async () => {
		const upper = `0x${L1_TX.slice(2).toUpperCase()}` as const
		const outcomes = [upper, L1_TX].map((l1TxHash) => new BridgeFailure("UNCERTAIN", { l1TxHash }))
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => oneReady(s.deployment),
					settle: async () => {
						throw outcomes.shift()
					},
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await confirmCollect(app.user)
		await within(await screen.findByRole("alert")).findByTitle(L1_TX)
		await app.user.click(screen.getByRole("button", { name: "Collect on Ethereum" }))
		await app.user.click(review().getByRole("button", { name: "Collect" }))
		await waitFor(() => expect(outcomes).toHaveLength(0))
		const alert = within(await screen.findByRole("alert"))
		expect(alert.getAllByTitle(L1_TX)).toHaveLength(1)
		expect(alert.queryByText(/An earlier collect/)).toBeNull()
	})

	test("a failure read before the exit settled leaves the row once a Refresh reads it collected", async () => {
		let settled = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => oneReady(s.deployment).map((v) => ({ ...v, status: settled ? "settled" : v.status })),
					settle: async () => {
						settled = true
						throw new BridgeFailure("UNCERTAIN")
					},
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await confirmCollect(app.user)
		await waitFor(() => expect(screen.getByTestId("exit-row").dataset.status).toBe("settled"))
		expect(screen.queryByRole("alert")).toBeNull()
	})

	test("an exit's amount shows in full on its row and in the review that collects it", async () => {
		const views = (d: { id: string; token: ExitTicket["token"] }): ExitView[] =>
			oneReady(d).map((v) => ({ ...v, ticket: { ...v.ticket, amount: 25_005_000n } }))
		const app = renderApp({ patch: (s) => ({ ...s, exits: withViews({ tickets: async () => views(s.deployment), settle: vi.fn() }) }) })
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		within(await screen.findByTestId("exit-row")).getByText("25.005")
		await app.user.click(screen.getByRole("button", { name: "Collect on Ethereum" }))
		expect(review().getByText("Amount").nextElementSibling?.textContent).toBe("25.005USDC")
	})

	test("the review names sender and payee, says a separate sender is linked to the payee, and refuses the owner without an explicit yes", async () => {
		const settle = vi.fn(async () => L1_TX)
		const app = renderApp({ patch: (s) => ({ ...s, exits: withViews({ tickets: async () => oneReady(s.deployment), settle }) }) })
		await signIn(app.user)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const open = async () => {
			await app.user.click(await screen.findByRole("button", { name: "Collect on Ethereum" }))
			return within(await screen.findByTestId("collect-review"))
		}
		const collect = () => review().getByRole<HTMLButtonElement>("button", { name: "Collect" })
		;(await open()).getByText("This is your pool owner's address")
		expect(collect().disabled).toBe(true)
		await app.user.click(review().getByRole("button", { name: "Back" }))
		act(() => app.control.selectL1Account("sender"))
		;(await open()).getByText(new RegExp(`from ${ACCOUNTS.sender} that pays ${ACCOUNTS.owner}`))
		review().getByText("This links two addresses in public")
		expect(collect().disabled).toBe(false)
		await app.user.click(review().getByRole("button", { name: "Back" }))
		act(() => app.control.selectL1Account("owner"))
		await (await open()).findByText("This is your pool owner's address")
		await app.user.click(review().getByTestId("collect-owner-override"))
		await app.user.click(collect())
		await waitFor(() =>
			expect(settle).toHaveBeenCalledWith(expect.anything(), { sender: ACCOUNTS.owner, demo: false }, expect.anything()),
		)
	})

	test("a collect confirmed before the owner signed in with its sender sends nothing at the handoff", async () => {
		let release: () => void = () => {}
		const sent = vi.fn()
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => oneReady(s.deployment),
					settle: async (_t, _from, on) => {
						await new Promise<void>((r) => {
							release = r
						})
						try {
							on.handoff()
						} catch {
							throw new ProviderError(4001, "The wallet context changed; nothing was sent.")
						}
						sent()
						return L1_TX
					},
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await confirmCollect(app.user)
		await app.user.click(screen.getByRole("button", { name: "Balances" }))
		await signIn(app.user)
		release()
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await screen.findByText(/signed in with the sending account before the collect went out/)
		expect(sent).not.toHaveBeenCalled()
	})

	test("a collect still in flight when the Exits screen is left and reopened is not offered again", async () => {
		let release: (h: typeof L2_TX) => void = () => {}
		const settle = vi.fn(() => new Promise<typeof L2_TX>((r) => (release = r)))
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => oneReady(s.deployment),
					settle,
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await confirmCollect(app.user)
		await app.user.click(screen.getByRole("button", { name: "Balances" }))
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		// The row says the collect is out in place of its button, so there is nothing to send twice.
		await screen.findByText("Collecting on Ethereum")
		expect(screen.queryByRole("button", { name: "Collect on Ethereum" })).toBeNull()
		release(L2_TX)
		const collect = () => screen.getByRole("button", { name: "Collect on Ethereum" }) as HTMLButtonElement
		await waitFor(() => expect(collect().disabled).toBe(false))
		expect(settle).toHaveBeenCalledTimes(1)
	})

	test("a collect held while the wallet moves to another chain says the wallet changed and nothing was sent", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => [
						{
							key: { deployment: s.deployment.id, l2TxHash: L2_TX, messageIndexInTx: 0 },
							ticket: {
								kind: "public",
								token: s.deployment.token,
								payee: ACCOUNTS.owner,
								amount: 1n,
								l2TxHash: L2_TX,
								messageIndexInTx: 0,
							},
							status: "ready",
						},
					],
					settle: async (_t, _sender, on) => {
						app.control.setL1Chain(1)
						// The stack's guard answers a refused handoff with a 4001, which reads like the wallet's own no.
						try {
							on.handoff()
						} catch {
							throw new ProviderError(4001, "The wallet context changed; nothing was sent.")
						}
						return L2_TX
					},
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const collect = await screen.findByRole("button", { name: "Collect on Ethereum" })
		await waitFor(() => expect((collect as HTMLButtonElement).disabled).toBe(false))
		await confirmCollect(app.user, collect)
		await screen.findByText(messageOf("CONTEXT_CHANGED"))
	})

	test("a failed read of the exits says so, and Try again reads them; an empty answer reads No exits yet", async () => {
		// The page asks a failed read once more after 1 s; fake time passes that wait instead of real time.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		let down = true
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					...s.exits,
					tickets: async () => {
						reads++
						return down ? Promise.reject(new Error("rpc down")) : []
					},
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await waitFor(() => expect(reads).toBe(1))
		await act(async () => {})
		await act(() => vi.advanceTimersByTimeAsync(1_000))
		await screen.findByText(/^We could not read the exits paying /)
		expect(reads).toBe(2)
		down = false
		await app.user.click(screen.getByRole("button", { name: "Try again" }))
		await screen.findByText("No exits yet")
		expect(screen.queryByText(/^We could not read the exits paying /)).toBeNull()
	})

	test("a payee looked up whose exits cannot be read leaves the account's exits listed and collectable", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		const OTHER = "0x00000000000000000000000000000000000000d9"
		const settle = vi.fn(async () => L1_TX)
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async (p) => (p.toLowerCase() === OTHER ? Promise.reject(new Error("rpc down")) : oneReady(s.deployment)),
					settle,
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await screen.findByTestId("exit-row")
		await app.user.type(screen.getByLabelText("Look up exits for another payee"), getAddress(OTHER))
		await app.user.click(screen.getByRole("button", { name: "Look up" }))
		await act(async () => {})
		await act(() => vi.advanceTimersByTimeAsync(1_000))
		await screen.findByRole("alert")
		expect(screen.getAllByTestId("exit-row").map((r) => r.dataset.status)).toEqual(["ready"])
		await confirmCollect(app.user)
		await waitFor(() => expect(settle).toHaveBeenCalledOnce())
	})

	test.each(["EXIT_NOT_READY", "TICKET_NOT_FOUND"] as const)(
		"a collect the chain refuses with %s is Not collected, in the code's words, with nothing sent",
		async (code) => {
			const app = renderApp({
				patch: (s) => ({
					...s,
					exits: withViews({
						tickets: async () => oneReady(s.deployment),
						settle: async () => Promise.reject(new BridgeFailure(code)),
					}),
				}),
			})
			await app.user.click(screen.getByRole("button", { name: "Exits" }))
			await confirmCollect(app.user)
			const alert = within(await screen.findByRole("alert"))
			alert.getByText("Not collected")
			alert.getByText(messageOf(code))
			expect(alert.queryByText(/Transaction/)).toBeNull()
			expect(screen.getByTestId("exit-row").dataset.status).toBe("ready")
			expect(app.control.state().sent.l1).toBe(0)
		},
	)

	test("the review closes Collect with the chain's reason while the wallet is on another chain", async () => {
		const app = renderApp({ patch: (s) => ({ ...s, exits: withViews({ ...s.exits, tickets: async () => oneReady(s.deployment) }) }) })
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		act(() => app.control.setL1Chain(1))
		await app.user.click(await screen.findByRole("button", { name: "Collect on Ethereum" }))
		const collect = () => review().getByRole<HTMLButtonElement>("button", { name: "Collect" })
		await waitFor(() => expect(collect().disabled).toBe(true))
		review().getByText(messageOf("CHAIN_MISMATCH"))
		act(() => app.control.setL1Chain(31337))
		await waitFor(() => expect(collect().disabled).toBe(false))
	})

	test("a row whose ticket cannot be read says so and offers nothing; a read row keeps its status and Collect while its next read waits, and drops Collect once that read fails", async () => {
		// The page asks a failed read once more after 1 s; fake time passes that wait instead of real time.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true })
		onTestFinished(() => void vi.useRealTimers())
		const reads: { ok(s: ExitStatus): void; fail(e: Error): void }[] = []
		const app = renderApp({
			patch: (s) => {
				const [view] = oneReady(s.deployment) as [ExitView]
				const { l2TxHash: _, messageIndexInTx: __, ...body } = view.ticket
				const unread = { key: { ...view.key, messageIndexInTx: 1, unread: ACCOUNTS.owner }, body, ticket: null }
				return {
					...s,
					exits: {
						tickets: async () => [{ key: view.key, body, ticket: view.ticket }, unread],
						status: () => new Promise<ExitStatus>((ok, fail) => reads.push({ ok, fail })),
						settle: vi.fn(),
						forget: () => {},
					},
				}
			},
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const statuses = () => screen.getAllByTestId("exit-row").map((r) => r.dataset.status)
		await waitFor(() => expect(statuses()).toEqual(["checking", "unreadable"]))
		within(screen.getAllByTestId("exit-row")[1] as HTMLElement).getByText("Status could not be read")
		act(() => reads[0]?.ok("ready"))
		await waitFor(() => expect(statuses()).toEqual(["ready", "unreadable"]))
		await app.user.click(screen.getByRole("button", { name: "Refresh" }))
		await waitFor(() => expect(reads).toHaveLength(2))
		expect(statuses()).toEqual(["ready", "unreadable"])
		expect(screen.getAllByRole("button", { name: "Collect on Ethereum" })).toHaveLength(1)
		act(() => reads[1]?.fail(new Error("rpc down")))
		await act(() => vi.advanceTimersByTimeAsync(1_000))
		await waitFor(() => expect(reads).toHaveLength(3))
		act(() => reads[2]?.fail(new Error("rpc down")))
		await waitFor(() => expect(statuses()).toEqual(["unreadable", "unreadable"]))
		expect(screen.queryByRole("button", { name: "Collect on Ethereum" })).toBeNull()
	})

	test("with no Ethereum account and no payee entered, the screen says there is no payee to look up", async () => {
		const app = renderApp({ patch: (s) => ({ ...s, l1: { ...s.l1, accounts: async () => [] } }) })
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await screen.findByText("No payee to look up")
		expect(screen.queryByText("No exits yet")).toBeNull()
	})
})
