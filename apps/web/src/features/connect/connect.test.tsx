// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import type { Address, Hex } from "viem"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { RECOVERY_PLAIN, RECOVERY_PRECISE, RECOVERY_PRECISE_NO_EXITS } from "../../app/copy"
import { CHECKED_HUB } from "../../data/adapters/checked-hub"
import { BridgeFailure, messageOf, ProviderError } from "../../data/errors"
import { CONNECT_GRANT, READ_GRANT } from "./ConnectDialog"
import { NETWORK_UNKNOWN, SIGNED_NOT_OPENED, signingSteps } from "./EthereumSignIn"
import { FAKE_SIGNATURE } from "../../data/fixtures/l1"
import { ACCOUNTS } from "../../data/fixtures/seed"
import type { L1Port } from "../../data/ports"
import type { DataSource } from "../../data/source"
import { emojiMismatchError } from "../../data/wallet/types"
import { shortHex } from "../../ui"
import { clickSignIn, connectAztec, renderApp, seededStore } from "../../test-utils/app"

afterEach(cleanup)

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name })

type WalletEvents = { accounts(a: Address[]): void; chain(chainId: number): void }

/**
 * An Ethereum wallet that lists no account until asked, whose events a test fires itself: `request`
 * runs once after the first request's answer is read, `reads` once at the first network read after it.
 */
function sharingWallet(s: DataSource, during: { request?: (e: WalletEvents) => void; reads?: (e: WalletEvents) => void }) {
	let shared = false
	const fire = { request: during.request, reads: during.reads }
	const onAccounts = new Set<(a: Address[]) => void>()
	const onChain = new Set<(chainId: number) => void>()
	const e: WalletEvents = {
		accounts(a) {
			shared = a.length > 0
			for (const f of [...onAccounts]) f(a)
		},
		chain: (chainId) => {
			for (const f of [...onChain]) f(chainId)
		},
	}
	const once = (k: keyof typeof fire) => {
		const f = fire[k]
		fire[k] = undefined
		f?.(e)
	}
	const requestAccounts = vi.fn(async () => {
		shared = true
		const answer = await s.l1.accounts()
		once("request")
		return answer
	})
	const l1: L1Port = {
		...s.l1,
		accounts: async () => (shared ? s.l1.accounts() : []),
		chainId: async () => {
			if (shared) once("reads")
			return s.l1.chainId()
		},
		requestAccounts,
		onAccountsChanged: (f) => {
			onAccounts.add(f)
			return () => void onAccounts.delete(f)
		},
		onChainChanged: (f) => {
			onChain.add(f)
			return () => void onChain.delete(f)
		},
	}
	return { l1, requestAccounts }
}

describe("connect", () => {
	// Fails if the connect step again says it asks for addresses and contract calls only: the grant also reads private data.
	test("the connect step names the private reads its request asks for", async () => {
		const app = renderApp()
		await app.user.click(screen.getByTestId("connect-button"))
		const dialog = within(await screen.findByTestId("connect-dialog"))
		dialog.getByText(CONNECT_GRANT)
		expect(
			["private balances and notes", "private events", "register", "simulate", "fees"].filter((w) => !CONNECT_GRANT.includes(w)),
		).toEqual([])
	})

	// Fails if a build that asks for no send still says its wallet is asked to send or to have the fees paid, or names a
	// simulation beyond the one read it asks for.
	test("the connect step of a build that reads only says it asks for no send, and names its one simulated read", async () => {
		const app = renderApp({ build: { noExitCosigner: true } })
		await app.user.click(screen.getByTestId("connect-button"))
		within(await screen.findByTestId("connect-dialog")).getByText(READ_GRANT)
		expect([/\bsend transactions\b/, /fees/, /simulate transactions/].filter((w) => w.test(READ_GRANT))).toEqual([])
		expect(READ_GRANT).toContain("simulate the read of your public balance at the token. It asks for no send.")
	})

	test("a wallet on another chain is asked to switch and never to sign; a failed sign-in says what to do; signing in again works", async () => {
		const app = renderApp()
		await waitFor(() => expect(button("Sign in with Ethereum").disabled).toBe(false))
		act(() => app.control.setL1Chain(1))
		await screen.findByText("Your Ethereum wallet is on another network")
		expect(button("Sign in with Ethereum").disabled).toBe(true)
		await app.user.click(button("Switch to the local chain (31337)"))
		await waitFor(() => expect(screen.queryByText("Your Ethereum wallet is on another network")).toBeNull())
		expect(screen.queryByTestId("switch-network")).toBeNull()
		app.control.failNext("open", "RPC_FAILED")
		await clickSignIn(app.user)
		await screen.findByText(messageOf("RPC_FAILED"))
		await clickSignIn(app.user, "Sign in again")
		await screen.findByText("Notes by label")
	})

	test("a sign-in that fails after the wallet signed says the wallet signed and nothing was sent; one that fails before does not", async () => {
		let failAfterSigning = true
		const app = renderApp({
			patch: (s) => ({
				...s,
				sessions: {
					...s.sessions,
					async open(a) {
						const session = await s.sessions.open(a)
						if (!failAfterSigning) return session
						session.close()
						throw new BridgeFailure("RPC_FAILED")
					},
				},
			}),
		})
		await clickSignIn(app.user)
		const callout = await screen.findByRole("alert")
		within(callout).getByText(messageOf("RPC_FAILED"))
		within(callout).getByText(SIGNED_NOT_OPENED[2])
		// The wallet's answers may not be valid signatures, and the page keeps neither: it says only what the page knows.
		expect(SIGNED_NOT_OPENED[2]).toMatch(/^Your wallet answered both sign-in requests, and the page sent no transaction\./)
		failAfterSigning = false
		app.control.failNext("open", "RPC_FAILED")
		await clickSignIn(app.user, "Sign in again")
		await waitFor(() => expect(screen.queryByText(SIGNED_NOT_OPENED[2])).toBeNull())
		screen.getByText(messageOf("RPC_FAILED"))
		await clickSignIn(app.user, "Sign in again")
		await screen.findByText("Notes by label")
	})

	test("a refused second prompt is the wallet's no, after 1 of 2 answered, and signing in again asks for both", async () => {
		let calls = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					signTypedData: async (owner, td) => {
						calls++
						if (calls === 2) throw new ProviderError(4001, "User rejected the request.")
						return s.l1.signTypedData(owner, td)
					},
				},
			}),
		})
		await clickSignIn(app.user)
		const callout = await screen.findByRole("alert")
		within(callout).getByText(messageOf("WALLET_REJECTED"))
		within(callout).getByText(SIGNED_NOT_OPENED[1])
		expect(SIGNED_NOT_OPENED[1]).toMatch(/^Your wallet answered 1 of 2 sign-in requests, and the page sent nothing\./)
		await clickSignIn(app.user, "Sign in again")
		await screen.findByText("Notes by label")
		expect(calls).toBe(4)
	})

	test("the switch trusts only the wallet's network event: a no or a success with no event leaves the callout, and a wallet that cannot switch is pointed to itself", async () => {
		const answers: ("asked" | "declined" | "manual")[] = ["declined", "asked", "manual"]
		const switchChain = vi.fn(async () => answers.shift() ?? "manual")
		const app = renderApp({ patch: (s) => ({ ...s, l1: { ...s.l1, switchChain } }) })
		act(() => app.control.setL1Chain(1))
		await screen.findByText("Your Ethereum wallet is on another network")
		for (const _ of ["declined", "asked"]) {
			await app.user.click(button("Switch to the local chain (31337)"))
			await waitFor(() => expect(button("Switch to the local chain (31337)").disabled).toBe(false))
		}
		expect(screen.getByText("Your Ethereum wallet is on another network")).toBeTruthy()
		expect(screen.queryByRole("alert")).toBeNull()
		expect(screen.queryByText(/did not switch from here/)).toBeNull()
		await app.user.click(button("Switch to the local chain (31337)"))
		await screen.findByText(
			"Your wallet did not switch from here. Open it to answer any request it shows, or switch it to the local chain (31337) there.",
		)
		expect(switchChain).toHaveBeenCalledTimes(3)
		expect(button("Sign in with Ethereum").disabled).toBe(true)
	})

	test("a late answer to an earlier switch request does not reopen a newer one still waiting", async () => {
		const answers: ((o: "asked") => void)[] = []
		const switchChain = vi.fn(() => new Promise<"asked">((r) => answers.push(r)))
		const app = renderApp({ patch: (s) => ({ ...s, l1: { ...s.l1, switchChain } }) })
		act(() => app.control.setL1Chain(1))
		await app.user.click(await screen.findByRole("button", { name: "Switch to the local chain (31337)" }))
		expect(button("Switch to the local chain (31337)").disabled).toBe(true)
		act(() => app.control.setL1Chain(5))
		await waitFor(() => expect(button("Switch to the local chain (31337)").disabled).toBe(false))
		await app.user.click(button("Switch to the local chain (31337)"))
		await act(async () => answers[0]?.("asked"))
		expect(button("Switch to the local chain (31337)").disabled).toBe(true)
		await act(async () => answers[1]?.("asked"))
		expect(button("Switch to the local chain (31337)").disabled).toBe(false)
	})

	test("Sign in waits for the wallet's network, and an account event re-reads one the first read missed", async () => {
		let reads = 0
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: { ...s.l1, chainId: () => (reads++ === 0 ? Promise.reject(new Error("the wallet is locked")) : s.l1.chainId()) },
			}),
		})
		await waitFor(() => expect(screen.queryByText(messageOf("NO_SENDER"))).toBeNull())
		expect(button("Sign in with Ethereum").disabled).toBe(true)
		screen.getByText(NETWORK_UNKNOWN)
		act(() => app.control.selectL1Account("sender"))
		act(() => app.control.selectL1Account("owner"))
		await clickSignIn(app.user)
		await screen.findByText("Notes by label")
	})

	test("a wallet that has shared no account with this page is asked for one at Sign in, then signs", async () => {
		let shared = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					accounts: async () => (shared ? s.l1.accounts() : []),
					requestAccounts: vi.fn(async () => {
						shared = true
						return s.l1.accounts()
					}),
				},
			}),
		})
		await clickSignIn(app.user)
		await screen.findByText("Notes by label")
		expect(app.source.l1.requestAccounts).toHaveBeenCalledOnce()
	})

	test("an account event during the request wins: the session's owner is the wallet's selection at signature, not the account shared", async () => {
		let shared = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					accounts: async () => (shared ? s.l1.accounts() : []),
					requestAccounts: async () => {
						shared = true
						const answer = await s.l1.accounts()
						app.control.selectL1Account("sender")
						return answer
					},
				},
			}),
		})
		await clickSignIn(app.user)
		const pool = within(await screen.findByTestId("pool-panel"))
		await pool.findByText(shortHex(ACCOUNTS.sender))
		expect(pool.queryByText(shortHex(ACCOUNTS.owner))).toBeNull()
	})

	test.each([
		["before the request's answer", "request"],
		["during the reads after it", "reads"],
	] as const)("a wallet that empties its accounts %s leaves no account, and the next Sign in asks again", async (_, when) => {
		const held: { wallet?: ReturnType<typeof sharingWallet> } = {}
		const app = renderApp({
			patch: (s) => {
				held.wallet = sharingWallet(s, { [when]: (e: WalletEvents) => e.accounts([]) })
				return { ...s, l1: held.wallet.l1 }
			},
		})
		await clickSignIn(app.user)
		await screen.findByText(messageOf("NO_SENDER"))
		await clickSignIn(app.user, "Sign in again")
		await screen.findByText("Notes by label")
		expect(held.wallet?.requestAccounts).toHaveBeenCalledTimes(2)
	})

	test("a network event during the reads after the request is newer than the read, so the sign-in is refused", async () => {
		const app = renderApp({ patch: (s) => ({ ...s, l1: sharingWallet(s, { reads: (e) => e.chain(1) }).l1 }) })
		await clickSignIn(app.user)
		await screen.findByText("Your Ethereum wallet is on another network")
		expect(screen.queryByText("Notes by label")).toBeNull()
	})

	test("a sign-in replaced by Forget this device while the wallet's accounts are read asks it for none", async () => {
		let reads = 0
		let release: (a: Address[]) => void = () => {}
		const requestAccounts = vi.fn(async () => [ACCOUNTS.owner])
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					accounts: () => (reads++ === 0 ? Promise.resolve([]) : new Promise<Address[]>((r) => (release = r))),
					requestAccounts,
				},
			}),
		})
		await clickSignIn(app.user)
		await screen.findByText("Loading the pool code")
		await app.user.click(button("Details"))
		await app.user.click(button("Forget this device"))
		await app.user.click(button("Forget"))
		await act(async () => release([]))
		await act(() => new Promise((r) => setTimeout(r, 20)))
		expect(requestAccounts).not.toHaveBeenCalled()
	})

	test("a sign-in replaced while the wallet's account prompt is open reads nothing more once it closes", async () => {
		let answer: () => void = () => {}
		let reads = 0
		const requestAccounts = vi.fn(
			() =>
				new Promise<Address[]>((r) => {
					answer = () => r([ACCOUNTS.owner])
				}),
		)
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					accounts: async () => {
						reads++
						return []
					},
					requestAccounts,
				},
			}),
		})
		await clickSignIn(app.user)
		await screen.findByText("Share your account in your Ethereum wallet")
		expect(requestAccounts).toHaveBeenCalledOnce()
		await app.user.click(button("Details"))
		await app.user.click(button("Forget this device"))
		await app.user.click(button("Forget"))
		const before = reads
		await act(async () => answer())
		await act(() => new Promise((r) => setTimeout(r, 20)))
		expect(reads).toBe(before)
	})

	// Fails if the page tells the user to share an account while it only reads the one the wallet already shared.
	test("Sign in clicked before the first account read lands does not ask a wallet that already shared one", async () => {
		let calls = 0
		let listed = () => {}
		const requestAccounts = vi.fn(async (): Promise<never> => {
			throw Object.assign(new Error("eth_requestAccounts is not supported"), { code: 4200 })
		})
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					accounts: () => {
						calls++
						if (calls === 1) return new Promise<never>(() => {})
						if (calls > 2) return s.l1.accounts()
						return new Promise<Address[]>((r) => (listed = () => void s.l1.accounts().then(r)))
					},
					requestAccounts,
				},
			}),
		})
		await clickSignIn(app.user)
		await screen.findByText("Loading the pool code")
		expect(screen.queryByText("Share your account in your Ethereum wallet")).toBeNull()
		await act(async () => listed())
		await screen.findByText("Notes by label")
		expect(requestAccounts).not.toHaveBeenCalled()
	})

	test("a locked wallet that answers neither an account nor its network can still be asked at Sign in", async () => {
		let unlocked = false
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					accounts: async () => (unlocked ? s.l1.accounts() : []),
					chainId: async () => {
						if (!unlocked) throw new Error("the wallet is locked")
						return s.l1.chainId()
					},
					requestAccounts: async () => {
						unlocked = true
						return s.l1.accounts()
					},
				},
			}),
		})
		await clickSignIn(app.user)
		await screen.findByText("Notes by label")
	})

	test("an account with no pool notes is told so, and offered the deposit or, on an operator's pool, the pool app", async () => {
		for (const operator of [false, true]) {
			const store = seededStore((s) => {
				if (operator) s.operator = true
			})
			const app = renderApp({ store })
			act(() => app.control.selectL1Account("sender"))
			await clickSignIn(app.user)
			await screen.findByText("No notes yet")
			screen.getByText(
				`This app finds no notes for this account in this pool. ${operator ? "Deposit through the pool app" : "Use Mint and deposit"} to create one.`,
			)
			expect(screen.queryAllByRole("button", { name: "Mint and deposit" }).length).toBe(operator ? 0 : 1)
			cleanup()
		}
	})

	test("a declined grant hides balances and disables the token actions with a reason; connecting again with the grant restores them", async () => {
		const app = renderApp()
		app.control.declineNextGrant()
		await connectAztec(app.user)
		await screen.findByText("Your balances are hidden from this page")
		const pub = within(screen.getByTestId("public-row"))
		expect(pub.getByRole<HTMLButtonElement>("button", { name: "Shield" }).disabled).toBe(true)
		expect(pub.getAllByText(messageOf("NOT_GRANTED")).length).toBeGreaterThan(0)
		await app.user.click(screen.getByTestId("disconnect-button"))
		await connectAztec(app.user)
		await screen.findAllByTestId("label-row")
		await waitFor(() =>
			expect(within(screen.getByTestId("public-row")).getByRole<HTMLButtonElement>("button", { name: "Shield" }).disabled).toBe(
				false,
			),
		)
	})
})

describe("the shell", () => {
	const PUBLIC_EXIT = "Withdraw to Ethereum from your public balance"
	const LABEL_EXIT = "Withdraw from a label"
	// Fails if Details lists an action the build refuses as one the wallet did not allow, which no reconnect changes, or
	// leaves out a label's withdrawal the build offers, or hides the public one's refusal behind it; or if it gives a
	// page without the ragequit the recovery sentence that promises leaving, or one with it the sentence without.
	test.each([
		{ build: "exits", b: {}, refused: [] as string[] },
		{
			build: "no exit co-signer",
			b: { noExitCosigner: true as const },
			// It reads only: every send is refused, the claim of a bridge among them.
			refused: [
				"Claim a bridge",
				"Leave to Ethereum (ragequit)",
				"Send privately",
				"Send from several labels",
				"Unshield",
				PUBLIC_EXIT,
				LABEL_EXIT,
				"Shield",
				"Request a payment",
				"Pay a request",
				"Unshield public notes",
			],
		},
		{
			build: "a checked hub, with claims that publish no S1",
			b: { checkedHub: CHECKED_HUB },
			refused: ["Send privately", "Send from several labels", "Unshield", PUBLIC_EXIT, LABEL_EXIT, "Request a payment"],
		},
		// A send from several labels and a label's withdrawal go out sealed here, though the pair send it never uses and
		// the public balance's withdrawal stay refused.
		{
			build: "a checked hub, with claims that publish an S1",
			b: { checkedHub: CHECKED_HUB, claimS1: true as const },
			refused: ["Unshield", PUBLIC_EXIT, "Request a payment"],
		},
	])("Details on a page with $build lists the build's refusals apart from what the wallet allows", async ({ b, refused }) => {
		const app = renderApp({ build: b })
		await connectAztec(app.user)
		await app.user.click(button("Details"))
		const dialog = within(await screen.findByRole("dialog"))
		const allowed = within(dialog.getByTestId("wallet-allows"))
			.getAllByRole("listitem")
			.map((li) => li.textContent)
		expect(allowed).toContain("Read balances: allowed")
		expect(allowed.includes("Request a payment: allowed")).toBe(!refused.includes("Request a payment"))
		expect(allowed.includes(`${LABEL_EXIT}: allowed`)).toBe(!refused.includes(LABEL_EXIT))
		for (const name of refused)
			expect(
				allowed.some((line) => line?.startsWith(`${name}:`)),
				name,
			).toBe(false)
		const offered = dialog.queryByTestId("page-refuses")
		expect(
			offered === null
				? []
				: within(offered)
						.getAllByRole("listitem")
						.map((li) => li.textContent),
		).toEqual(refused)
		// A build whose wallet seals its ragequit has its own sentence, which the next test reads.
		if ("claimS1" in b) return
		const recovery = dialog.getByTestId("recovery-precise").textContent
		const leaves = !refused.includes("Leave to Ethereum (ragequit)")
		expect(recovery).toBe((leaves ? RECOVERY_PRECISE : RECOVERY_PRECISE_NO_EXITS).replaceAll("`", ""))
	})

	// Fails if a page whose ragequit only a wallet that builds spend requests can make shows, on the page or in Details, a
	// recovery sentence that leaves that wallet and the account it needs unsaid.
	test("a page whose wallet builds its ragequit names that wallet and the account in both recovery sentences", async () => {
		const app = renderApp({ build: { checkedHub: CHECKED_HUB, claimS1: true } })
		const needs = /a wallet that builds spend requests.*added (to it )?for the bridge/
		expect(screen.getByText(/^You can leave from any device/).textContent).toMatch(needs)
		await connectAztec(app.user)
		await app.user.click(button("Details"))
		expect(screen.getByTestId("recovery-precise").textContent).toMatch(needs)
	})

	// Fails if Details calls Request a payment allowed while the wallet withholds the read of its codes, which the button
	// needs as well as the opening.
	test("Details calls Request a payment not allowed when the wallet allows the opening but not the read of its codes", async () => {
		const app = renderApp()
		act(() => app.control.withholdEvents())
		await connectAztec(app.user)
		await app.user.click(button("Details"))
		const dialog = within(await screen.findByRole("dialog"))
		const allowed = within(dialog.getByTestId("wallet-allows"))
			.getAllByRole("listitem")
			.map((li) => li.textContent)
		expect([allowed.includes("Request a payment: not allowed"), allowed.includes("Pay a request: allowed")]).toEqual([true, true])
	})

	test("the page carries the plain recovery sentence and Details the precise one; Forget this device signs out and deletes this device's records", async () => {
		const app = renderApp({
			patch: (s) => ({ ...s, sessions: { ...s.sessions, forget: vi.fn(s.sessions.forget) }, exits: { ...s.exits, forget: vi.fn() } }),
		})
		screen.getByText(RECOVERY_PLAIN)
		await clickSignIn(app.user)
		await screen.findByText("Notes by label")
		await app.user.click(button("Details"))
		expect(screen.getByTestId("recovery-precise").textContent).toBe(RECOVERY_PRECISE.replaceAll("`", ""))
		await app.user.click(button("Forget this device"))
		await app.user.click(button("Forget"))
		await waitFor(() => expect(app.source.sessions.forget).toHaveBeenCalledOnce())
		await waitFor(() => expect(app.source.exits.forget).toHaveBeenCalledOnce())
		await app.user.keyboard("{Escape}")
		await screen.findByRole("button", { name: "Sign in with Ethereum" })
	})

	test("a Forget this device that fails says so and keeps its question open, and a retry that succeeds closes it", async () => {
		const forget = vi.fn().mockRejectedValueOnce(new BridgeFailure("PAGE_LOAD_FAILED")).mockResolvedValue(undefined)
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
		onTestFinished(() => quiet.mockRestore())
		const app = renderApp({ patch: (s) => ({ ...s, sessions: { ...s.sessions, forget } }) })
		await app.user.click(button("Details"))
		await app.user.click(button("Forget this device"))
		await app.user.click(button("Forget"))
		expect((await screen.findByRole("alert")).textContent).toContain("Forget this device did not finish")
		await app.user.click(button("Forget"))
		await waitFor(() => expect(screen.queryByRole("button", { name: "Forget" })).toBeNull())
		expect([forget.mock.calls.length, screen.queryByRole("alert")]).toEqual([2, null])
	})

	// Fails if a sign-in's words name a wait other than the one under way: the wallet's account prompt, the pool code,
	// each signature, then the session's reads once the wallet answered both.
	test("a sign-in says what it waits on: the account, the pool code, each signature, then the session's reads", async () => {
		const gate = () => {
			let open = () => {}
			return { held: new Promise<void>((r) => (open = r)), open: () => open() }
		}
		const [share, code, reads] = [gate(), gate(), gate()]
		let shared = false
		let answer: (signature: Hex) => void = () => {}
		const signTypedData = vi.fn(() => new Promise<Hex>((resolve) => (answer = resolve)))
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: {
					...s.l1,
					signTypedData,
					accounts: async () => (shared ? s.l1.accounts() : []),
					requestAccounts: async () => {
						await share.held
						shared = true
						return s.l1.accounts()
					},
				},
				sessions: {
					...s.sessions,
					open: (a) =>
						code.held.then(() =>
							s.sessions.open({
								...a,
								sign: async (td, step) => {
									const signature = await a.sign(td, step)
									if (step === "bridge") await reads.held
									return signature
								},
							}),
						),
				},
			}),
		})
		const TITLES = [
			"Share your account in your Ethereum wallet",
			"Loading the pool code",
			"Signature 1 of 2: your pool keys",
			"Signature 2 of 2: your bridge keys",
			"Opening your pool session",
		]
		const shown = async (title: string) => {
			await screen.findByText(title)
			expect(TITLES.filter((t) => screen.queryByText(t) !== null)).toEqual([title])
		}
		await clickSignIn(app.user)
		await shown("Share your account in your Ethereum wallet")
		await act(async () => share.open())
		await shown("Loading the pool code")
		await act(async () => code.open())
		await shown("Signature 1 of 2: your pool keys")
		screen.getByText(
			'Anyone with this signature can spend your pool notes, so sign it only in an app you trust with them. Your wallet shows the privacy pool\'s own request, SecretDerivation, which begins "This signature is used to deterministically derive application-specific secrets". Scroll it to its end before you confirm. It names no site and no contract, so your wallet may show an address of zeros. It opens your pool notes on every network. It sends nothing and costs no gas. Another text would make other keys, and your notes would not open.',
		)
		expect(signTypedData).toHaveBeenCalledOnce()
		await act(async () => answer(FAKE_SIGNATURE))
		await shown("Signature 2 of 2: your bridge keys")
		screen.getByText(
			/^Anyone with this signature can test whether an Aztec account received your bridges, so do not sign it on another site\. Your wallet shows a request named BridgeKeys, which begins "Derive your Label bridge keys"\. Scroll it to its end before you confirm, and check that it is for the local chain \(31337\) and the contract 0x[0-9a-fA-F]{40}; your wallet may show only the contract's first and last characters\. It opens the keys that find, track and claim your bridges through that contract\. It sends nothing, costs no gas and cannot move your pool notes\.$/,
		)
		expect(signTypedData).toHaveBeenCalledTimes(2)
		await act(async () => answer(FAKE_SIGNATURE))
		await shown("Opening your pool session")
		screen.getByText("Your wallet answered both. The page checks both answers and connects to the pool; this sends nothing.")
		await act(async () => reads.open())
		await screen.findByText("Notes by label")
	})

	test("a sign-in replaced by Forget this device before its first signature is asked for never reaches the wallet", async () => {
		let resume = () => {}
		const held = new Promise<void>((r) => (resume = r))
		const signTypedData = vi.fn(async () => FAKE_SIGNATURE)
		const app = renderApp({
			patch: (s) => ({
				...s,
				l1: { ...s.l1, signTypedData },
				sessions: { ...s.sessions, open: (a) => held.then(() => s.sessions.open(a)) },
			}),
		})
		await clickSignIn(app.user)
		await screen.findByText("Loading the pool code")
		await app.user.click(button("Details"))
		await app.user.click(button("Forget this device"))
		await app.user.click(button("Forget"))
		await act(async () => resume())
		await act(() => new Promise((r) => setTimeout(r, 20)))
		expect(signTypedData).not.toHaveBeenCalled()
	})

	test("a sign-in the wallet answers after Forget this device stays signed out", async () => {
		let answer: (signature: Hex) => void = () => {}
		const signTypedData = vi.fn(() => new Promise<Hex>((resolve) => (answer = resolve)))
		const app = renderApp({ patch: (s) => ({ ...s, l1: { ...s.l1, signTypedData } }) })
		await clickSignIn(app.user)
		await screen.findByText("Signature 1 of 2: your pool keys")
		await app.user.click(button("Details"))
		await app.user.click(button("Forget this device"))
		await app.user.click(button("Forget"))
		await app.user.keyboard("{Escape}")
		await screen.findByRole("button", { name: "Sign in with Ethereum" })
		await act(async () => answer(FAKE_SIGNATURE))
		expect(screen.queryByText("Notes by label")).toBeNull()
		screen.getByRole("button", { name: "Sign in with Ethereum" })
		// The replaced sign-in asks nothing more: its second prompt never reaches the wallet.
		expect(signTypedData).toHaveBeenCalledOnce()
	})

	test("the second prompt's step says the bridge keys find and track, not claim, on a build that only reads", () => {
		const d = { chainId: 11155111, portal: "0x00000000000000000000000000000000000000a1" as Address }
		const claims = signingSteps(d)["signing-bridge"].body
		const reads = signingSteps({ ...d, noExitCosigner: true })["signing-bridge"].body
		expect(claims).toContain(
			"for Sepolia and the contract 0x00000000000000000000000000000000000000a1; your wallet may show only the contract's first and last characters. It opens the keys that find, track and claim your bridges",
		)
		expect(reads).toBe(claims.replace("find, track and claim", "find and track"))
	})

	test("codes that differ connect nothing and say so; Search again finds the wallet, and They match connects", async () => {
		const app = renderApp()
		await app.user.click(screen.getByTestId("connect-button"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-reject"))
		expect((await screen.findByTestId("connect-error")).textContent).toBe(emojiMismatchError().message)
		expect(screen.queryByTestId("aztec-account")).toBeNull()
		await app.user.click(screen.getByTestId("connect-retry"))
		await app.user.click(await screen.findByTestId("wallet-option"))
		await app.user.click(await screen.findByTestId("emoji-confirm"))
		await screen.findByTestId("aztec-account")
	})

	test("with no wallet answering, the search says so, and Cancel closes the dialog with nothing connected", async () => {
		const app = renderApp({ patch: (s) => ({ ...s, wallet: async () => ({ ...(await s.wallet()), discover: async () => {} }) }) })
		await app.user.click(screen.getByTestId("connect-button"))
		const status = () => screen.getByTestId("discovery-status")
		await waitFor(() => expect(status().dataset.done).toBe("true"))
		expect(status().textContent).toBe("No wallet answered. Open your wallet, then search again.")
		expect(screen.queryByTestId("wallet-option")).toBeNull()
		await app.user.click(screen.getByTestId("connect-cancel"))
		await waitFor(() => expect(screen.queryByTestId("connect-dialog")).toBeNull())
		expect(screen.queryByTestId("aztec-account")).toBeNull()
	})
})
