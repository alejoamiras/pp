// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import { type Address, getAddress, isAddressEqual } from "viem"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { MAX_SETTLES, MULTICALL3 } from "@pp/bridge-core/batch"
import type { ExitStatus, ExitTicket, SettleOutcome } from "../../data/stack-types"
import { BridgeFailure, messageOf, ProviderError } from "../../data/errors"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { ACCOUNTS, LABELS } from "../../data/fixtures/seed"
import type { ExitPort, ExitView } from "../../data/ports"
import type { DataSource } from "../../data/source"
import { shortHex } from "../../ui"
import { clickSignIn, invalidations, renderApp, signIn } from "../../test-utils/app"
import type { CollectFailure } from "../../app/context"
import type { InFlight } from "../../app/useInFlight"
import { collectable } from "./collect-batch"
import { PROVING_UNCOLLECTABLE, PROVING_UNTIL_FINAL } from "./ExitsScreen"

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
function withViews(p: {
	tickets(payee: Address): Promise<ExitView[]>
	settle: ExitPort["settle"]
	settleBatch?: ExitPort["settleBatch"]
	limit?: number
}): ExitPort {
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
		settleBatch:
			p.settleBatch ??
			(async () => {
				throw new Error("no batch expected")
			}),
		settleLimit: async () => p.limit ?? MAX_SETTLES,
		forget: () => {},
	}
}

/** One ready public exit to the owner. */
const oneReady = (d: { id: string; token: ExitTicket["token"] }, payee: Address = ACCOUNTS.owner): ExitView[] => [
	{
		key: { deployment: d.id, l2TxHash: L2_TX, messageIndexInTx: 0 },
		ticket: { kind: "public", token: d.token, payee, amount: 1n, l2TxHash: L2_TX, messageIndexInTx: 0 },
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
		["MINED_UNREAD", L1_TX, "Not confirmed", /went through, but the page could not read its result yet\. Don't send it again/],
		["RPC_FAILED", undefined, "Not collected", /^A network request failed, and this step sent nothing\. Try again\.$/],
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

	// Fails if a collect's end reads the posted lists again: they load in the background at the page's own pace and a check
	// reads only what is loaded, so a load at a collect's end would tell whoever runs the bot when the collect ended.
	test("a collect's end reads the exits again, and leaves the allow list alone", async () => {
		let settled = false
		const settle = async () => {
			settled = true
			return L2_TX
		}
		const tickets = async (d: Parameters<typeof oneReady>[0]) =>
			oneReady(d).map((v): ExitView => ({ ...v, status: settled ? "settled" : v.status }))
		const app = renderApp({ patch: (s) => ({ ...s, exits: withViews({ tickets: () => tickets(s.deployment), settle }) }) })
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const count = invalidations()
		await confirmCollect(app.user)
		await waitFor(() => expect(screen.getByTestId("exit-row").dataset.status).toBe("settled"))
		expect(count().allowList).toBe(0)
	})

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
		// Every earlier collect is known by its transaction, so none is unread.
		expect(review().queryByText(/could not read whether an earlier collect went out/)).toBeNull()
		await app.user.click(review().getByRole("button", { name: "Collect" }))
		const alert = within(await screen.findByRole("alert"))
		await alert.findByText(messageOf("WALLET_REJECTED"))
		alert.getByText("Not confirmed")
		alert.getByTitle(L1_TX)
		alert.getByTitle(L1_TX_2)
	})

	test("the review warns of an earlier collect that may still pay though the page knows no transaction for it", async () => {
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => oneReady(s.deployment),
					settle: async () => {
						throw new BridgeFailure("UNCERTAIN")
					},
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await confirmCollect(app.user)
		await within(await screen.findByRole("alert")).findByText("Not confirmed")
		await app.user.click(screen.getByRole("button", { name: "Collect on Ethereum" }))
		review().getByText("An earlier collect may still pay this out")
		review().getByText(/could not read whether an earlier collect went out/)
	})

	test("a retry that reverts keeps an earlier collect the page has no transaction for on the row and in the review", async () => {
		const outcomes = [new BridgeFailure("UNCERTAIN"), new BridgeFailure("REVERTED", { l1TxHash: L1_TX })]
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
		await within(await screen.findByRole("alert")).findByText("Not confirmed")
		await confirmCollect(app.user)
		const alert = within(await screen.findByRole("alert"))
		await alert.findByTitle(L1_TX)
		alert.getByText("Not confirmed")
		alert.getByText(/An earlier collect this page has no transaction for may still pay this exit out/)
		await app.user.click(screen.getByRole("button", { name: "Collect on Ethereum" }))
		review().getByText(/could not read whether an earlier collect went out/)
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

	// Fails if the owner collecting an exit that pays the owner is asked for a yes, or refused at the handoff, though it adds
	// no link; or if another sender paying the owner is not told the link names the owner.
	test("the owner collecting its own exit is asked nothing; another sender is told the link names the pool owner's address", async () => {
		const handed = vi.fn()
		const settle = vi.fn<ExitPort["settle"]>(async (_t, _from, on) => {
			on.handoff()
			handed()
			return L1_TX
		})
		const app = renderApp({ patch: (s) => ({ ...s, exits: withViews({ tickets: async () => oneReady(s.deployment), settle }) }) })
		await signIn(app.user)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const open = async () => {
			await app.user.click(await screen.findByRole("button", { name: "Collect on Ethereum" }))
			return within(await screen.findByTestId("collect-review"))
		}
		const collect = () => review().getByRole<HTMLButtonElement>("button", { name: "Collect" })
		act(() => app.control.selectL1Account("sender"))
		;(await open()).getByText(new RegExp(`from ${ACCOUNTS.sender} that pays your pool owner's address ${ACCOUNTS.owner}`))
		review().getByText(/Collecting from that address instead adds no link/)
		expect(collect().disabled).toBe(false)
		await app.user.click(review().getByRole("button", { name: "Back" }))
		act(() => app.control.selectL1Account("owner"))
		const own = await open()
		expect([own.queryByText("This is your pool owner's address"), own.queryByText("This links two addresses in public")]).toEqual([
			null,
			null,
		])
		await app.user.click(collect())
		await waitFor(() =>
			expect(settle).toHaveBeenCalledWith(expect.anything(), { sender: ACCOUNTS.owner, demo: false }, expect.anything()),
		)
		await waitFor(() => expect(handed).toHaveBeenCalledOnce())
	})

	// Fails if the handoff lets the owner's address pay another payee without a yes, or refuses it collecting its own exit.
	test.each([
		{ payee: ACCOUNTS.sender, pays: "another payee", goes: false },
		{ payee: ACCOUNTS.owner, pays: "the owner itself", goes: true },
	])("a collect confirmed before the owner signed in with its sender, paying $pays, goes out: $goes", async ({ payee, goes }) => {
		let release: () => void = () => {}
		const sent = vi.fn()
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async () => oneReady(s.deployment, payee),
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
		if (goes) await waitFor(() => expect(sent).toHaveBeenCalledOnce())
		else await screen.findByText(/signed in with the sending account before the collect went out/)
		expect([sent.mock.calls.length, screen.queryByText(/signed in with the sending account/) === null]).toEqual([goes ? 1 : 0, goes])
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
						settleBatch: vi.fn(),
						settleLimit: async () => 0,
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
type Control = ReturnType<typeof renderApp>["control"]
type Spec = { payee: Address; amount: bigint; label?: bigint }

/** Exits read from `status` at each call, one per spec at its own message index; a spec with a label is a ragequit. */
function collectAllApp(
	specs: Spec[],
	status: ExitStatus[],
	settleBatch: ExitPort["settleBatch"],
	limit?: number,
	settle: ExitPort["settle"] = vi.fn(),
	wrap: (s: DataSource) => DataSource = (s) => s,
) {
	const views = (d: { id: string; token: ExitTicket["token"] }): ExitView[] =>
		specs.map(({ payee, amount, label }, i) => {
			const base = { token: d.token, payee, amount, l2TxHash: L2_TX, messageIndexInTx: i }
			const ticket: ExitTicket = label === undefined ? { kind: "public", ...base } : { kind: "ragequit", ...base, label }
			return { key: { deployment: d.id, l2TxHash: L2_TX, messageIndexInTx: i }, ticket, status: status[i] ?? "ready" }
		})
	return renderApp({
		patch: (s) =>
			wrap({
				...s,
				exits: withViews({
					tickets: async (payee) => views(s.deployment).filter((v) => isAddressEqual(v.ticket.payee, payee)),
					settle,
					settleBatch,
					...(limit === undefined ? {} : { limit }),
				}),
			}),
	})
}

/**
 * A batch as the port answers it: a ticket already settled reads `already`, one in `unpaid` goes out and
 * does not pay, the rest are collected by `L1_TX`. Nothing is sent unless the handoff passes.
 */
const batchOver = (status: ExitStatus[], o: { unpaid?: number[]; before?: () => void } = {}) =>
	vi.fn<ExitPort["settleBatch"]>(async (ts, _from, on) => {
		const settled = ts.map((t) => status[t.messageIndexInTx] === "settled")
		o.before?.()
		on.plan?.(settled.map((s) => (s ? { kind: "already", tx: L1_TX_2 } : { kind: "sending" })))
		on.handoff()
		return ts.map((t, i): SettleOutcome => {
			if (settled[i]) return { kind: "already", tx: L1_TX_2 }
			if (o.unpaid?.includes(i)) return { kind: "failed", tx: L1_TX }
			status[t.messageIndexInTx] = "settled"
			return { kind: "collected", tx: L1_TX }
		})
	})

const allReview = () => within(screen.getByTestId("collect-all-review"))
const ticketStates = () =>
	allReview()
		.getAllByTestId("collect-all-ticket")
		.map((li) => li.dataset.state)
const fact = (term: string) => allReview().getByText(term).nextElementSibling?.textContent
const owned = (n: number): Spec[] => Array.from({ length: n }, (_, i) => ({ payee: ACCOUNTS.owner, amount: BigInt(i + 1) }))

/** Two ready public exits to the owner and a proving one. */
const READY_READY_PROVING: ExitStatus[] = ["ready", "ready", "proving"]
const threeViews = (d: { id: string; token: ExitTicket["token"] }): ExitView[] =>
	READY_READY_PROVING.map((s, i) => ({
		key: { deployment: d.id, l2TxHash: L2_TX, messageIndexInTx: i },
		ticket: { kind: "public", token: d.token, payee: ACCOUNTS.owner, amount: 1n, l2TxHash: L2_TX, messageIndexInTx: i },
		status: s,
	}))
const reasonOf = (b: HTMLElement) => document.getElementById(b.getAttribute("aria-describedby") ?? "")?.textContent ?? null

describe("collect all", () => {
	// Fails if a page that refuses exits offers a Collect that could only fail at its confirm, or promises a collect.
	test("a page with no exit co-signer lists exits but closes Collect and Collect all up front, and promises no collect", async () => {
		const settle = vi.fn()
		const settleBatch = vi.fn()
		const status = READY_READY_PROVING
		const app = renderApp({
			patch: (s) => ({
				...s,
				deployment: { ...s.deployment, noExitCosigner: true },
				exits: withViews({ tickets: async () => threeViews(s.deployment), settle, settleBatch }),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const reason = messageOf("COSIGNER_MISSING")
		await waitFor(() => expect(screen.getAllByTestId("exit-row").map((r) => r.dataset.status)).toEqual(status))
		const closed = [...screen.getAllByRole("button", { name: "Collect on Ethereum" }), await screen.findByTestId("collect-all")]
		for (const button of closed) {
			expect((button as HTMLButtonElement).disabled).toBe(true)
			expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe(reason)
		}
		const proving = screen.getAllByTestId("exit-row")[2] as HTMLElement
		within(proving).getByText(PROVING_UNCOLLECTABLE)
		expect(within(proving).queryByText(/stays ready/)).toBeNull()
		expect(PROVING_UNCOLLECTABLE).not.toMatch(/version of this page|nothing is lost/)
		expect(screen.queryByText(/collected once its epoch is proven|Collecting sends one Ethereum transaction/)).toBeNull()
		screen.getByText("This page offers no withdrawals to Ethereum. Exits made elsewhere that pay you show here.")
		expect(settle).not.toHaveBeenCalled()
		expect(settleBatch).not.toHaveBeenCalled()
	})

	// Fails if a page whose ragequit the enclave signer co-signs closes Collect for refusing the withdrawals, keeps Collect
	// or Collect all open while the page's verdict on that signer stands or closed once a check passes, or promises a
	// collect before Ethereum has finalized the exit's proof.
	test("where the enclave signer co-signs, the signer's verdict closes Collect and Collect all with its reason, and a passing check reopens them", async () => {
		const settle = vi.fn()
		const app = renderApp({
			build: { checkedHub: CHECKED_HUB, signer: true },
			patch: (s) => ({
				...s,
				deployment: { ...s.deployment, claimS1: true },
				exits: withViews({ tickets: async () => threeViews(s.deployment), settle }),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const buttons = () => [...screen.getAllByRole("button", { name: "Collect on Ethereum" }), screen.getByTestId("collect-all")]
		await waitFor(() => expect(buttons().map(reasonOf)).toEqual([null, null, null]))
		within(screen.getAllByTestId("exit-row")[2] as HTMLElement).getByText(PROVING_UNTIL_FINAL)
		screen.getByText("Leaving to Ethereum takes two steps: the exit on Aztec, then collecting it on Ethereum.")
		app.control.failSigner("SIGNER_UNREACHABLE")
		await act(async () => app.source.signer?.check())
		const REASON = "This page could not reach the bridge's enclave signer, or finish checking it in time."
		await waitFor(() => expect(buttons().map(reasonOf)).toEqual([REASON, REASON, REASON]))
		within(screen.getByTestId("exits-screen")).getByTestId("signer-stop")
		app.control.failSigner(null)
		await act(async () => app.source.signer?.check())
		await waitFor(() => expect(buttons().map(reasonOf)).toEqual([null, null, null]))
		expect(screen.queryByTestId("signer-stop")).toBeNull()
		expect(settle).not.toHaveBeenCalled()
	})

	// Fails if an exit still waiting, where the enclave signer's policy co-signs only what Ethereum has finalized, says in
	// its badge or its note that a proof alone lets it be collected, or that an identical exit paid in its place needs its
	// proof finalized, where only the exit's own does; or if a page whose collect waits for no finality names it.
	test.each([
		{ build: "the enclave signer's policy", b: { checkedHub: CHECKED_HUB, claimS1: true as const }, final: true },
		{ build: "no such policy", b: {}, final: false },
	])(
		"on a page with $build, a proving exit's badge and note name Ethereum's finality only where its collect waits for it",
		async ({ b, final }) => {
			const app = renderApp({
				build: b,
				patch: (s) => ({ ...s, exits: withViews({ tickets: async () => threeViews(s.deployment), settle: vi.fn() }) }),
			})
			await app.user.click(screen.getByRole("button", { name: "Exits" }))
			await waitFor(() => expect(screen.getAllByTestId("exit-row").map((r) => r.dataset.status)).toEqual(READY_READY_PROVING))
			const proving = (screen.getAllByTestId("exit-row")[2] as HTMLElement).textContent ?? ""
			expect(/Waiting for a finalized epoch proof/.test(proving), proving).toBe(final)
			expect(/Waiting for an epoch proof/.test(proving), proving).toBe(!final)
			expect(
				/its epoch is proven and Ethereum has finalized that proof, .*; if an identical exit was paid in its place, also once that exit's epoch is proven\./.test(
					proving,
				),
				proving,
			).toBe(final)
			expect(proving).not.toMatch(/finalized that exit's/)
			expect(/finalized/.test(proving), proving).toBe(final)
		},
	)

	// Fails if the signer's stop on Exits, where a person signed out of the pool can still collect, promises a re-check the
	// page makes only while signed in and shown, or leaves out collecting, which the verdict closes as well; or if signing
	// in, which starts that re-check, does not say so.
	test("signed out, the signer's stop on Exits names collecting and offers Check again in place of a re-check by itself", async () => {
		const app = renderApp({ build: { checkedHub: CHECKED_HUB, signer: true, claimS1: true } })
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		app.control.failSigner("SIGNER_UNREACHABLE")
		await act(async () => app.source.signer?.check())
		const stop = () => screen.getByTestId("signer-stop").textContent ?? ""
		await waitFor(() => expect(stop()).toMatch(/so it sends, claims and collects nothing more for now\./))
		expect(stop()).toMatch(/Use Check again to check it once more\./)
		expect(stop()).not.toMatch(/checks again by itself/)
		await app.user.click(screen.getByRole("button", { name: "Balances" }))
		await clickSignIn(app.user)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await waitFor(() => expect(stop()).toMatch(/The page checks again by itself\./))
		expect(stop()).not.toMatch(/Use Check again/)
	})

	// Fails if a collect review, single or batch, leaves out that a sender which bridged in ties that bridge to the exit,
	// for any sender: the page knows only the bridges it sent, so it says this to every one and never calls one clear.
	test.each([
		{ sender: "another account", signedIn: true, account: "sender", payee: ACCOUNTS.owner },
		{ sender: "the payee itself", signedIn: true, account: "owner", payee: ACCOUNTS.owner },
		{ sender: "the pool owner paying another payee", signedIn: true, account: "owner", payee: ACCOUNTS.sender, owner: true },
		{ sender: "an account signed out of the pool", signedIn: false, account: "sender", payee: ACCOUNTS.sender },
		{ sender: "no account at all", signedIn: false, account: null, payee: ACCOUNTS.sender },
	] as const)("every collect review says a sender that bridged in ties that bridge to the exit: $sender", async (c) => {
		const status: ExitStatus[] = ["ready", "ready"]
		// A locked wallet tells the page it shares no account.
		const listeners: ((a: Address[]) => void)[] = []
		const lockable = (s: DataSource): DataSource => ({
			...s,
			l1: {
				...s.l1,
				onAccountsChanged: (f) => {
					listeners.push(f)
					return s.l1.onAccountsChanged(f)
				},
			},
		})
		const specs = owned(2).map((spec) => ({ ...spec, payee: c.payee }))
		const app = collectAllApp(specs, status, batchOver(status), undefined, vi.fn(), lockable)
		if (c.signedIn) await signIn(app.user)
		if (c.account === null)
			act(() => {
				for (const f of listeners) f([])
			})
		else act(() => app.control.selectL1Account(c.account))
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		const listed = c.account === "sender" || (c.account === "owner" && c.payee === ACCOUNTS.owner)
		if (!listed) {
			await app.user.type(screen.getByLabelText("Look up exits for another payee"), c.payee)
			await app.user.click(screen.getByRole("button", { name: "Look up" }))
		}
		const rows = await screen.findAllByRole("button", { name: "Collect on Ethereum" })
		await app.user.click(rows[0] as HTMLElement)
		expect(review().getByTestId("collect-entry-note").textContent).toBe(
			"If the account sending this collect ever sent a bridge in, collecting from it ties that bridge to this exit in public. Collect from an account that did not.",
		)
		// The owner's yes and the missing sender each take their own branch of the review; the note stands outside both.
		if ("owner" in c) review().getByTestId("collect-owner-override")
		if (c.account === null) review().getByText("No Ethereum account")
		await app.user.click(review().getByRole("button", { name: "Back" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 2 paying/ }))
		expect(allReview().getByTestId("collect-entry-note").textContent).toBe(
			"If the account sending these collects ever sent a bridge in, collecting from it ties that bridge to these exits in public. Collect from an account that did not.",
		)
		if ("owner" in c) allReview().getByTestId("collect-owner-override")
	})

	test("reviews one payee's ready exits, their total and Multicall3's full address, then collects them in one batch from the reviewed sender", async () => {
		const status: ExitStatus[] = ["ready", "ready", "ready", "proving", "ready"]
		const owner = ACCOUNTS.owner
		const specs = [
			{ payee: owner, amount: 1_250_000n, label: LABELS.active },
			{ payee: owner, amount: 2_000_000n },
			{ payee: owner, amount: 2_500_000n },
			{ payee: owner, amount: 4_000_000n },
			{ payee: ACCOUNTS.sender, amount: 1n },
		]
		const settleBatch = batchOver(status)
		const app = collectAllApp(specs, status, settleBatch)
		await signIn(app.user)
		act(() => app.control.selectL1Account("sender"))
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: new RegExp(`^Collect all 3 paying ${shortHex(owner)}`) }))
		// The sender's own single ready exit gets no Collect all of its own.
		expect(screen.getAllByTestId("collect-all")).toHaveLength(1)
		expect(ticketStates()).toEqual(["listed", "listed", "listed"])
		expect(fact("Total of 3 exits")).toBe("5.75USDC")
		// In full, as the wallet prompt shows it.
		expect(fact("Sent to (Multicall3)")).toBe(MULTICALL3)
		allReview().getByText(/Your wallet shows one call to Multicall3 at the address above/)
		allReview().getByText(
			new RegExp(
				`The 3 collects are one transaction from ${ACCOUNTS.sender} that pays your pool owner's address ${owner} under the labels listed`,
			),
		)
		status[1] = "settled"
		await app.user.click(allReview().getByRole("button", { name: "Collect all 3" }))
		await allReview().findByText("All 3 exits are collected")
		allReview().getByText("1 had already been collected by another transaction.")
		expect(ticketStates()).toEqual(["collected", "already", "collected"])
		expect(settleBatch).toHaveBeenCalledOnce()
		const [tickets, from] = settleBatch.mock.calls[0]!
		// Largest amount first.
		expect(tickets.map((t) => t.messageIndexInTx)).toEqual([2, 1, 0])
		expect(from).toEqual({ sender: ACCOUNTS.sender, demo: false })
	})

	// Fails if the batch asks the owner for a yes, or refuses it at the handoff, when every exit pays the owner itself.
	test("the owner collecting its own exits in one batch is asked nothing and the batch goes out from its address", async () => {
		const status: ExitStatus[] = ["ready", "ready"]
		const settleBatch = batchOver(status)
		const app = collectAllApp(owned(2), status, settleBatch)
		await signIn(app.user)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 2 paying/ }))
		expect(allReview().queryByTestId("collect-owner-override")).toBeNull()
		await app.user.click(allReview().getByRole("button", { name: "Collect all 2" }))
		await allReview().findByText("All 2 exits are collected")
		expect(settleBatch.mock.calls[0]?.[1]).toEqual({ sender: ACCOUNTS.owner, demo: false })
	})

	test("a refused confirmation sends nothing, and the new review of what is left starts with the owner opt-in unchecked", async () => {
		const status: ExitStatus[] = ["ready", "ready", "ready"]
		const settleBatch = vi.fn<ExitPort["settleBatch"]>(async () => {
			throw new ProviderError(4001, "User rejected the request.")
		})
		const specs = owned(3).map((s) => ({ ...s, payee: ACCOUNTS.sender }))
		const app = collectAllApp(specs, status, settleBatch)
		await signIn(app.user)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.type(screen.getByLabelText("Look up exits for another payee"), ACCOUNTS.sender)
		await app.user.click(screen.getByRole("button", { name: "Look up" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 3 paying/ }))
		allReview().getByText(new RegExp(`Collect these 3 exits from the pool owner's address ${ACCOUNTS.owner} anyway`))
		const confirm = () => allReview().getByRole<HTMLButtonElement>("button", { name: "Collect all 3" })
		expect(confirm().disabled).toBe(true)
		await app.user.click(allReview().getByTestId("collect-owner-override"))
		await app.user.click(confirm())
		await allReview().findByText(messageOf("WALLET_REJECTED"))
		expect(ticketStates()).toEqual(["failed", "failed", "failed"])
		await app.user.click(allReview().getByRole("button", { name: "Collect the remaining 3" }))
		expect(ticketStates()).toEqual(["listed", "listed", "listed"])
		expect(allReview().getByTestId<HTMLInputElement>("collect-owner-override").checked).toBe(false)
		expect(confirm().disabled).toBe(true)
	})

	test("while the wallet asks, the dialog says what the one transaction carries once the batch shrank to one exit", async () => {
		const status: ExitStatus[] = ["ready", "ready", "ready"]
		let mined: (outcomes: SettleOutcome[]) => void = () => {}
		// What the dialog shows at the moment the wallet is asked, not once React gets round to it.
		let atWallet = { text: "", states: [] as (string | undefined)[] }
		const settleBatch = vi.fn<ExitPort["settleBatch"]>(async (_ts, _from, on) => {
			on.plan?.([{ kind: "already", tx: L1_TX_2 }, { kind: "refused" }, { kind: "sending" }])
			atWallet = { text: screen.getByTestId("collect-all-review").textContent ?? "", states: ticketStates() }
			on.handoff()
			return new Promise((resolve) => {
				mined = resolve
			})
		})
		const app = collectAllApp(owned(3), status, settleBatch)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 3 paying/ }))
		await app.user.click(allReview().getByRole("button", { name: "Collect all 3" }))
		await waitFor(() => expect(settleBatch).toHaveBeenCalledOnce())
		expect(atWallet.text).toMatch(new RegExp(`It collects 1 exit, 0\\.000001 ?USDC, through Multicall3 at ${MULTICALL3}\\.`))
		expect(atWallet.text).toContain("2 of the 3 listed are not in it.")
		expect(atWallet.states).toEqual(["already", "refused", "sending"])
		act(() => mined([{ kind: "already", tx: L1_TX_2 }, { kind: "refused" }, { kind: "collected", tx: L1_TX }]))
		await allReview().findByText("2 of 3 collected")
	})

	// Fails if a Collect all's end reads the posted lists, as a single collect's must not.
	test("a Collect all's end leaves the allow list alone", async () => {
		const status: ExitStatus[] = ["ready", "ready"]
		const app = collectAllApp(owned(2), status, batchOver(status))
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 2 paying/ }))
		const count = invalidations()
		await app.user.click(allReview().getByRole("button", { name: "Collect all 2" }))
		await allReview().findByText("All 2 exits are collected")
		expect([count().all > 0, count().allowList]).toEqual([true, 0])
	})

	test("a refused retry of each exit a batch may have paid keeps it held, so no Collect all offers them again", async () => {
		const settleBatch = vi.fn<ExitPort["settleBatch"]>(async (ts, _from, on) => {
			on.plan?.(ts.map(() => ({ kind: "sending" })))
			on.handoff()
			// The wallet's answer was lost after it may have broadcast: no hash.
			throw new BridgeFailure("UNCERTAIN")
		})
		const settle = vi.fn<ExitPort["settle"]>(async () => {
			throw new ProviderError(4001, "User rejected the request.")
		})
		const app = collectAllApp(owned(2), ["ready", "ready"], settleBatch, undefined, settle)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 2 paying/ }))
		await app.user.click(allReview().getByRole("button", { name: "Collect all 2" }))
		await allReview().findByText(/could not confirm whether your collect went out/)
		await app.user.click(allReview().getByRole("button", { name: "Close" }))
		for (const n of [0, 1]) {
			const row = within(screen.getAllByTestId("exit-row")[n] as HTMLElement)
			await confirmCollect(app.user, row.getByRole("button", { name: "Collect on Ethereum" }))
			await waitFor(() => expect(settle).toHaveBeenCalledTimes(n + 1))
		}
		for (const row of screen.getAllByTestId("exit-row")) {
			const alert = within(await within(row).findByRole("alert"))
			alert.getByText("Not confirmed")
			alert.getByText(/could not confirm whether your collect went out/)
		}
		expect(screen.queryByTestId("collect-all")).toBeNull()
	})

	test("a wallet without the send method says how to collect from another account or wallet, and the exit stays listed after the switch", async () => {
		const settle = vi.fn<ExitPort["settle"]>(async (_t, from, on) => {
			on.handoff()
			if (isAddressEqual(from.sender, ACCOUNTS.owner)) throw new BridgeFailure("WALLET_CANNOT_SEND")
			return L1_TX
		})
		const app = renderApp({
			patch: (s) => ({
				...s,
				exits: withViews({
					tickets: async (payee) => (isAddressEqual(payee, ACCOUNTS.owner) ? oneReady(s.deployment) : []),
					settle,
				}),
			}),
		})
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await confirmCollect(app.user)
		const alert = within(await screen.findByRole("alert"))
		alert.getByText("Not collected")
		alert.getByText(messageOf("WALLET_CANNOT_SEND"))
		// The exit was listed only as the selected account's: the collect keeps its payee listed.
		act(() => app.control.selectL1Account("sender"))
		await confirmCollect(app.user)
		await waitFor(() => expect(settle).toHaveBeenCalledTimes(2))
		expect(settle.mock.calls[1]?.[1].sender).toBe(ACCOUNTS.sender)
	})

	test("a batch the node refused for want of funds sent nothing: no exit is held, and both collects stay offered", async () => {
		const settleBatch = vi.fn<ExitPort["settleBatch"]>(async (ts, _from, on) => {
			on.plan?.(ts.map(() => ({ kind: "sending" })))
			on.handoff()
			throw new BridgeFailure("SENDER_NO_ETH")
		})
		const settle = vi.fn<ExitPort["settle"]>(async (_t, _from, on) => {
			on.handoff()
			throw new BridgeFailure("SENDER_NO_ETH")
		})
		const app = collectAllApp(owned(2), ["ready", "ready"], settleBatch, undefined, settle)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 2 paying/ }))
		await app.user.click(allReview().getByRole("button", { name: "Collect all 2" }))
		await allReview().findByText(messageOf("SENDER_NO_ETH"))
		expect(ticketStates()).not.toContain("unconfirmed")
		await app.user.click(allReview().getByRole("button", { name: "Close" }))
		const row = within(screen.getAllByTestId("exit-row")[0] as HTMLElement)
		await confirmCollect(app.user, row.getByRole("button", { name: "Collect on Ethereum" }))
		await within(await row.findByRole("alert")).findByText(messageOf("SENDER_NO_ETH"))
		await screen.findByRole("button", { name: /^Collect all 2 paying/ })
		expect(screen.queryByText("Not confirmed")).toBeNull()
		for (const r of screen.getAllByTestId("exit-row")) within(r).getByRole("button", { name: "Collect on Ethereum" })
	})

	test("a send that may have gone out holds only the exits its plan carried, named or not, and none is offered in a Collect all again", async () => {
		const status: ExitStatus[] = ["ready", "ready", "ready"]
		const settleBatch = vi.fn<ExitPort["settleBatch"]>(async (_ts, _from, on) => {
			on.plan?.([{ kind: "sending" }, { kind: "already", tx: L1_TX_2 }, { kind: "sending" }])
			on.handoff()
			// The wallet's answer was lost after it may have broadcast: no hash.
			throw new BridgeFailure("UNCERTAIN")
		})
		const app = collectAllApp(owned(3), status, settleBatch)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 3 paying/ }))
		status[1] = "settled"
		await app.user.click(allReview().getByRole("button", { name: "Collect all 3" }))
		await allReview().findByText(/could not confirm whether your collect went out/)
		expect(ticketStates()).toEqual(["unconfirmed", "already", "unconfirmed"])
		await app.user.click(allReview().getByRole("button", { name: "Close" }))
		await waitFor(() => expect(screen.getAllByTestId("exit-row").filter((r) => within(r).queryByText("Not confirmed"))).toHaveLength(2))
		expect(screen.queryByTestId("collect-all")).toBeNull()
	})

	test.each([
		["did not pay", { kind: "failed", tx: L1_TX }, "failed", /went out but did not pay/, 1],
		["could not be confirmed", { kind: "uncertain", tx: L1_TX }, "unconfirmed", /which this page could not confirm/, 0],
	] as const)("an exit the mined batch %s reads so with the batch's transaction", async (_, outcome, state, note, offered) => {
		const status: ExitStatus[] = ["ready", "ready", "ready"]
		const settleBatch = vi.fn<ExitPort["settleBatch"]>(async (ts, _from, on) => {
			on.plan?.(ts.map(() => ({ kind: "sending" })))
			on.handoff()
			status[0] = "settled"
			status[2] = "settled"
			return [{ kind: "collected", tx: L1_TX }, outcome, { kind: "collected", tx: L1_TX }]
		})
		const app = collectAllApp(owned(3), status, settleBatch)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 3 paying/ }))
		await app.user.click(allReview().getByRole("button", { name: "Collect all 3" }))
		await allReview().findByText("2 of 3 collected")
		allReview().getByText(note)
		allReview().getByTitle(L1_TX)
		expect(ticketStates()).toEqual(["collected", state, "collected"])
		expect(allReview().queryAllByRole("button", { name: "Collect the remaining 1" })).toHaveLength(offered)
	})

	test("an exit whose part of a mined batch paid nothing says so on its row, never that its transaction reverted", async () => {
		const status: ExitStatus[] = ["ready", "ready"]
		const app = collectAllApp(owned(2), status, batchOver(status, { unpaid: [1] }))
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 2 paying/ }))
		await app.user.click(allReview().getByRole("button", { name: "Collect all 2" }))
		await allReview().findByText("1 of 2 collected")
		await app.user.click(allReview().getByRole("button", { name: "Close" }))
		const alert = within(await screen.findByRole("alert"))
		alert.getByText("Not collected")
		alert.getByText(/The batch transaction did not pay this exit/)
		expect(alert.queryByText(/reverted/)).toBeNull()
		alert.getByTitle(L1_TX)
	})

	test.each([
		["account", (c: Control) => c.selectL1Account("sender")],
		["chain", (c: Control) => c.setL1Chain(1)],
	])("sends nothing once the wallet's %s is no longer the reviewed one at the handoff", async (_, change) => {
		const status: ExitStatus[] = ["ready", "ready"]
		const settleBatch = batchOver(status, { before: () => change(app.control) })
		const app = collectAllApp(owned(2), status, settleBatch)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await app.user.click(await screen.findByRole("button", { name: /^Collect all 2 paying/ }))
		await app.user.click(allReview().getByRole("button", { name: "Collect all 2" }))
		await allReview().findByText(messageOf("CONTEXT_CHANGED"))
		expect(status).toEqual(["ready", "ready"])
	})

	test("a ready exit joins a batch only while no earlier collect of it may still pay", () => {
		const v: ExitView = {
			key: { deployment: "d", l2TxHash: L2_TX, messageIndexInTx: 0 },
			ticket: {
				kind: "public",
				token: L1_TX as ExitTicket["token"],
				payee: ACCOUNTS.owner,
				amount: 1n,
				l2TxHash: L2_TX,
				messageIndexInTx: 0,
			},
			status: "ready",
		}
		const after = (f?: CollectFailure) => ({ has: () => false, failure: () => f }) as unknown as InFlight<CollectFailure>
		expect(collectable(after(), v)).toBe(true)
		expect(collectable(after({ code: "REVERTED", txHash: L1_TX }), v)).toBe(true)
		expect(collectable(after({ code: "REVERTED", txHash: L1_TX, earlier: [L1_TX_2] }), v)).toBe(false)
		expect(collectable(after({ code: "UNKNOWN" }), v)).toBe(false)
		expect(collectable(after({ code: "REVERTED", txHash: L1_TX, unreadEarlier: true }), v)).toBe(false)
	})

	test.each([
		[0, null],
		[2, "Collect 2 of 3 paying"],
	])("with a batch limit of %i the page offers %s", async (limit, name) => {
		const app = collectAllApp(owned(3), ["ready", "ready", "ready"], batchOver([]), limit)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await waitFor(() => expect(screen.getAllByTestId("exit-row").map((r) => r.dataset.status)).toEqual(["ready", "ready", "ready"]))
		if (name === null) {
			expect(screen.queryByTestId("collect-all")).toBeNull()
			return
		}
		await app.user.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }))
		expect(ticketStates()).toEqual(["listed", "listed"])
	})

	/**
	 * 20 ready exits to the owner with no co-signature to be had, the oldest, each of `bad`, then 3 that can be
	 * collected; the port leaves the 20 out of a batch and sends nothing when it holds no other.
	 */
	function strangerExits(bad: bigint) {
		const specs: Spec[] = [
			...Array.from({ length: 20 }, () => ({ payee: ACCOUNTS.owner, amount: bad })),
			...[5_000_000n, 6_000_000n, 7_000_000n].map((amount) => ({ payee: ACCOUNTS.owner, amount })),
		]
		const status: ExitStatus[] = specs.map(() => "ready")
		const settleBatch = vi.fn<ExitPort["settleBatch"]>(async (ts, _from, on) => {
			const out = ts.map((t): SettleOutcome => (t.messageIndexInTx < 20 ? { kind: "refused" } : { kind: "collected", tx: L1_TX }))
			if (out.every((o) => o.kind === "refused")) return out
			on.plan?.(out.map((o) => (o.kind === "refused" ? o : { kind: "sending" })))
			on.handoff()
			for (const t of ts) if (t.messageIndexInTx >= 20) status[t.messageIndexInTx] = "settled"
			return out
		})
		const sent = (call: number) => settleBatch.mock.calls[call]?.[0].map((t) => t.messageIndexInTx)
		return { app: collectAllApp(specs, status, settleBatch), sent }
	}
	const press = async (app: ReturnType<typeof collectAllApp>) => {
		await app.user.click(await screen.findByRole("button", { name: /^Collect 16 of 23 paying/ }))
		await app.user.click(allReview().getByRole("button", { name: "Collect all 16" }))
	}

	// Fails if a batch takes exits oldest first, so that older exits of one unit fill it ahead of the rest.
	test("a batch takes the largest exits first, so 20 older one-unit exits with no co-signature leave room for the 3 real ones", async () => {
		const { app, sent } = strangerExits(1n)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await press(app)
		await allReview().findByText("3 of 16 collected")
		expect(sent(0)?.slice(0, 3)).toEqual([22, 21, 20])
	})

	// Fails if the exits a batch left out lead the next one again, so that every press offers the same 16.
	test("a batch that leaves out all 16 sends nothing, and the next press takes the others first and reaches the 3 real ones", async () => {
		const { app, sent } = strangerExits(9_000_000n)
		await app.user.click(screen.getByRole("button", { name: "Exits" }))
		await press(app)
		await allReview().findByText("Nothing was sent")
		expect(sent(0)).toEqual(Array.from({ length: 16 }, (_, i) => i))
		await app.user.click(allReview().getByRole("button", { name: "Close" }))
		await press(app)
		await allReview().findByText("3 of 16 collected")
		expect(sent(1)).toEqual([16, 17, 18, 19, 22, 21, 20, ...Array.from({ length: 9 }, (_, i) => i)])
	})
})
