import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { type Address, getAddress, type Hash, type Hex, parseAbi, toHex } from "viem"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { Attempt } from "../ports"
import { walletWaits } from "../wallet-waits"
import { type InjectedWallet, reportSends, type StackL1, stackL1, trackPerson } from "./l1"

const TARGET = { l1ChainId: 31337, l1RpcUrl: "http://127.0.0.1:8545" }
const SENDER: Address = "0x00000000000000000000000000000000000000b2"
const PORTAL: Address = "0x00000000000000000000000000000000000000d4"
const TX: Hash = `0x${"ab".repeat(32)}`
/** A selector and one argument word, so the differential checks each forwarded send's calldata too. */
const CALLDATA: Hex = `0x5e7713e0${"00".repeat(31)}2a`

/** A wallet on `chainId` that logs every request and each send's `from`, and answers a send with `TX`. */
function wallet(chainId: number) {
	const methods: string[] = []
	const from: unknown[] = []
	const w: InjectedWallet = {
		async request({ method, params }) {
			methods.push(method)
			if (method === "eth_chainId") return `0x${chainId.toString(16)}`
			if (method === "eth_sendTransaction") {
				from.push((params as [{ from: unknown }])[0].from)
				return TX
			}
			throw Object.assign(new Error(`${method} unexpected`), { code: 4200 })
		},
	}
	return { w, methods, from }
}

const attempt = { sender: SENDER } as Attempt

describe("the stack's Ethereum port", () => {
	/** A collect's send through the guard, from a wallet that answers each send as `answer` says; the calls it got and the outcome. */
	async function collectThrough(answer: (method: string, n: number) => unknown, tracked: boolean, via: "settle" | "spend") {
		const calls: string[] = []
		const inner: InjectedWallet = {
			request({ method, params }) {
				calls.push(`${method} ${JSON.stringify(params, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`)
				if (method === "eth_chainId") return Promise.resolve(`0x${TARGET.l1ChainId.toString(16)}`)
				return answer(method, calls.length) as Promise<unknown>
			},
		}
		const l1 = stackL1(TARGET, inner, null, tracked ? walletWaits({ now: () => 0 }) : undefined)
		const client =
			via === "settle"
				? l1.settleWallet({ sender: SENDER, demo: false }, () => {})
				: l1.spendWallet({ sender: SENDER, demo: false } as Attempt, () => {}, { sent: (h) => calls.push(`sent ${h}`) })
		const outcome = await client.sendTransaction({ to: PORTAL, value: 0n, data: CALLDATA }).then(
			(hash) => ({ hash }),
			(e: unknown) => {
				const chain: unknown[] = []
				for (let x = e as { name?: unknown; code?: unknown; cause?: unknown } | undefined; x; x = x.cause as typeof x)
					chain.push([x.name, x.code])
				return { chain }
			},
		)
		return { calls, outcome }
	}

	const rpc = (code: number) => Object.assign(new Error(`rpc ${code}`), { code, data: { why: code } })

	test.each([
		["a wallet without the send method (-32601), asked again by viem", () => Promise.reject(rpc(-32601))],
		["a wallet that does not support the send method (-32004), asked again by viem", () => Promise.reject(rpc(-32004))],
		["the user's no (4001)", () => Promise.reject(rpc(4001))],
		[
			"a node error viem falls back after (-32000)",
			(m: string) => (m === "eth_sendTransaction" ? Promise.reject(rpc(-32000)) : Promise.resolve(TX)),
		],
		[
			"invalid params viem falls back after (-32602)",
			(m: string) => (m === "eth_sendTransaction" ? Promise.reject(rpc(-32602)) : Promise.resolve(TX)),
		],
		[
			"a wallet that throws at the call",
			() => {
				throw rpc(-32601)
			},
		],
		["a send that answers its hash", () => Promise.resolve(TX)],
	] as const)(
		"counting the person's wait changes neither the wallet's calls nor the outcome, for a settle and a spend: %s",
		async (_, answer) => {
			for (const via of ["settle", "spend"] as const) {
				const plain = await collectThrough(answer, false, via)
				const sends = plain.calls.filter((c) => /^(eth|wallet)_sendTransaction /.test(c))
				expect(sends.length, via).toBeGreaterThan(0)
				for (const c of sends) expect(JSON.parse(c.slice(c.indexOf(" ") + 1))[0].data, via).toBe(CALLDATA)
				expect(await collectThrough(answer, true, via), via).toEqual(plain)
			}
		},
	)

	test("the counting wrapper forwards each request once with the caller's error object, and the same listener to the wallet's events", async () => {
		const waits = walletWaits({ now: () => 0 })
		const refused = rpc(4001)
		const listened: [string, unknown][] = []
		const asked: unknown[] = []
		let calls = 0
		const inner: InjectedWallet = {
			request: (args) => {
				calls++
				asked.push(args)
				return Promise.reject(refused)
			},
			on: (event, f) => listened.push([`on:${event}`, f]),
			removeListener: (event, f) => listened.push([`off:${event}`, f]),
		}
		const w = trackPerson(inner, waits)
		await expect(w.request({ method: "eth_sendTransaction", params: [] })).rejects.toBe(refused)
		const bare = { method: "eth_requestAccounts" }
		await w.request(bare).catch(() => {})
		expect(asked.at(-1)).toBe(bare)
		const f = () => {}
		w.on?.("accountsChanged", f)
		w.removeListener?.("accountsChanged", f)
		expect([calls, listened, waits.oldest()]).toEqual([
			2,
			[
				["on:accountsChanged", f],
				["off:accountsChanged", f],
			],
			null,
		])
	})

	test("counts the injected wallet's asks of a person while they wait, never its reads or the demo sender's sends", async () => {
		const waits = walletWaits({ now: () => 0 })
		const seen: string[] = []
		const hang: InjectedWallet = {
			request: ({ method }) => {
				seen.push(`${method}:${waits.oldest()?.wallet ?? "none"}`)
				return method === "eth_chainId" ? Promise.resolve("0x7a69") : Promise.resolve([])
			},
		}
		const own = wallet(TARGET.l1ChainId)
		const l1 = stackL1(TARGET, hang, { address: SENDER, ready: async () => {}, provider: own.w }, waits)
		await l1.accounts()
		await l1.chainId()
		await l1.requestAccounts()
		await l1.switchChain()
		await l1.signTypedData(SENDER, { domain: {}, types: { M: [] }, primaryType: "M", message: {} } as never).catch(() => {})
		await l1
			.spendWallet({ sender: SENDER, demo: true } as Attempt, () => {}, { sent: () => {} })
			.sendTransaction({ to: PORTAL, value: 0n })
		expect(seen).toEqual([
			"eth_accounts:none",
			"eth_chainId:none",
			"eth_requestAccounts:ethereum",
			"wallet_switchEthereumChain:ethereum",
			"eth_signTypedData_v4:ethereum",
		])
		expect(waits.oldest()).toBeNull()
	})

	test("a spend sends from the attempt's sender on the target chain only, and the hook hears the wallet's hash", async () => {
		const sent: Hash[] = []
		const on = wallet(TARGET.l1ChainId)
		const client = stackL1(TARGET, on.w).spendWallet(attempt, () => {}, { sent: (h) => sent.push(h) })
		await expect(client.sendTransaction({ to: PORTAL, value: 0n })).resolves.toBe(TX)
		expect(sent).toEqual([TX])
		expect(on.from).toEqual([SENDER])

		const elsewhere = wallet(1)
		const wrongChain = stackL1(TARGET, elsewhere.w).spendWallet(attempt, () => {}, { sent: (h) => sent.push(h) })
		await expect(wrongChain.sendTransaction({ to: PORTAL, value: 0n })).rejects.toThrow(/chain/i)
		const changed = stackL1(TARGET, wallet(TARGET.l1ChainId).w).spendWallet(
			attempt,
			() => {
				throw new Error("account switched")
			},
			{ sent: (h) => sent.push(h) },
		)
		await expect(changed.sendTransaction({ to: PORTAL, value: 0n })).rejects.toMatchObject({
			details: expect.stringMatching(/nothing was sent/),
		})
		expect(elsewhere.methods).not.toContain("eth_sendTransaction")
		expect(sent).toEqual([TX])
	})

	test.each([
		["spend", (l1: StackL1, from: Pick<Attempt, "sender" | "demo">) => l1.spendWallet(from as Attempt, () => {}, { sent: () => {} })],
		["settle", (l1: StackL1, from: Pick<Attempt, "sender" | "demo">) => l1.settleWallet(from, () => {})],
	])("a %s from the dev account goes through the demo sender only under the page's choice", async (_, client) => {
		const DEV: Address = "0x00000000000000000000000000000000000000Aa"
		const own = wallet(TARGET.l1ChainId)
		const injected = wallet(TARGET.l1ChainId)
		const l1 = stackL1(TARGET, injected.w, { address: DEV, ready: async () => {}, provider: own.w })
		const send = (demo: boolean) => client(l1, { sender: DEV, demo }).sendTransaction({ to: PORTAL, value: 0n })
		// A passed check chooses nothing: a wallet holding the dev account still sends as itself.
		expect(l1.demo?.address).toBe(DEV)
		await l1.demo?.ready()
		await expect(send(false)).resolves.toBe(TX)
		expect([injected.from, own.from]).toEqual([[DEV], []])
		await expect(send(true)).resolves.toBe(TX)
		expect([injected.from, own.from]).toEqual([[DEV], [DEV]])
		// The choice routes only the dev account's own sends, and only where a demo sender is built in.
		await expect(client(l1, { sender: SENDER, demo: true }).sendTransaction({ to: PORTAL, value: 0n })).resolves.toBe(TX)
		await expect(
			client(stackL1(TARGET, injected.w), { sender: DEV, demo: true }).sendTransaction({ to: PORTAL, value: 0n }),
		).resolves.toBe(TX)
		expect([injected.from, own.from]).toEqual([[DEV, SENDER, DEV], [DEV]])
		expect(stackL1(TARGET, injected.w).demo).toBeUndefined()
	})

	test("a settle hears a missing send method from the injected wallet only, never from the demo sender", async () => {
		const DEV: Address = "0x00000000000000000000000000000000000000Aa"
		const lacking = (): InjectedWallet => ({
			request: ({ method }) =>
				method === "eth_chainId"
					? Promise.resolve("0x7a69")
					: method.endsWith("_sendTransaction")
						? Promise.reject(Object.assign(new Error("no such method"), { code: -32601 }))
						: Promise.resolve([]),
		})
		const l1 = stackL1(TARGET, lacking(), { address: DEV, ready: async () => {}, provider: lacking() })
		const heard: boolean[] = []
		for (const demo of [true, false])
			await expect(
				l1
					.settleWallet(
						{ sender: DEV, demo },
						() => {},
						() => heard.push(demo),
					)
					.sendTransaction({ to: PORTAL, value: 0n }),
			).rejects.toThrow()
		// viem asks again after the injected wallet's -32601, so it is heard twice.
		expect(heard).toEqual([false, false])
	})

	test("hears a hash only from a send method's answer, and passes every answer through as it came", async () => {
		const sent: Hash[] = []
		const answers: Record<string, unknown> = { eth_call: TX, eth_sendTransaction: "0x12", wallet_sendTransaction: TX }
		const p = reportSends({ request: async ({ method }) => answers[method] }, (h) => sent.push(h))
		for (const [method, answer] of Object.entries(answers)) await expect(p.request({ method })).resolves.toBe(answer)
		expect(sent).toEqual([TX])
	})

	test("lists only the addresses among the wallet's accounts, when asked and as they change", async () => {
		const listeners = new Map<string, (v: unknown) => void>()
		const odd = ["nope", 7, { toString: () => SENDER }, SENDER.toLowerCase()]
		const answers: Record<string, unknown> = { eth_accounts: odd, eth_requestAccounts: null }
		const w: InjectedWallet = {
			request: async ({ method }) => answers[method],
			on: (event, f) => listeners.set(event, f),
			removeListener: (event) => listeners.delete(event),
		}
		const l1 = stackL1(TARGET, w)
		await expect(l1.accounts()).resolves.toEqual([getAddress(SENDER)])
		await expect(l1.requestAccounts()).resolves.toEqual([])
		const heard: unknown[] = []
		const stop = [l1.onAccountsChanged((a) => heard.push(a)), l1.onChainChanged((id) => heard.push(id))]
		listeners.get("accountsChanged")?.(odd)
		listeners.get("chainChanged")?.("0x7a69")
		expect(heard).toEqual([[getAddress(SENDER)], 31337])
		for (const f of stop) f()
		expect(listeners.size).toBe(0)
	})

	test("the signature request reaches the wallet within the call, so a check made just before it still holds", async () => {
		const on = wallet(TARGET.l1ChainId)
		const td = { domain: { chainId: 31337 }, types: { D: [{ name: "a", type: "address" }] }, primaryType: "D", message: { a: SENDER } }
		const signing = stackL1(TARGET, on.w).signTypedData(SENDER, td as never)
		expect(on.methods).toEqual(["eth_signTypedData_v4"])
		await expect(signing).rejects.toThrow()
	})

	test("reads with CCIP-read off, so an OffchainLookup revert sends the page nowhere", () => {
		expect(stackL1(TARGET, undefined).reads.ccipRead).toBe(false)
	})

	test("reads over the bounded transport, each attempt within the bridge client's bound, body included", () => {
		expect(stackL1(TARGET, undefined).reads.transport).toMatchObject({
			key: BOUNDED_HTTP_KEY,
			timeout: L1_READ_TIMEOUT_MS,
			retryCount: 3,
		})
	})

	describe("a read pinned to a receipt's block", () => {
		const BLOCK: Hash = `0x${"c4".repeat(32)}`
		const TOKEN: Address = "0x00000000000000000000000000000000000000e5"
		const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"])
		type Answer = { result: Hex } | { error: { code: number; message: string } }

		/** An RPC endpoint that answers each request with the next of `answers` and logs each `eth_call`'s block parameter. */
		function endpoint(answers: Answer[]): unknown[] {
			const blocks: unknown[] = []
			vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
				const body = JSON.parse(init.body) as { id: number; method: string; params: unknown[] }
				if (body.method === "eth_call") blocks.push(body.params[1])
				const answer = answers.shift() ?? { error: { code: -32602, message: "no answer left" } }
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }), {
					headers: { "content-type": "application/json" },
				})
			})
			return blocks
		}
		afterEach(() => void vi.unstubAllGlobals())

		const read = () =>
			stackL1(TARGET, undefined).reads.readContract({
				address: TOKEN,
				abi: ERC20,
				functionName: "balanceOf",
				args: [SENDER],
				blockHash: BLOCK,
				requireCanonical: true,
			})

		test("names the block by hash, canonical only, and outlasts a backend that has not reached it yet", async () => {
			const lagging = { error: { code: -32001, message: `block not found: hash ${BLOCK}` } }
			const blocks = endpoint([lagging, { result: toHex(7n, { size: 32 }) }])
			await expect(read()).resolves.toBe(7n)
			expect(blocks).toEqual([
				{ blockHash: BLOCK, requireCanonical: true },
				{ blockHash: BLOCK, requireCanonical: true },
			])
		})

		test("rejects at once a block the node holds off its canonical chain", async () => {
			const blocks = endpoint([{ error: { code: -32000, message: "hash is not currently canonical" } }])
			await expect(read()).rejects.toThrow(/not currently canonical/)
			expect(blocks).toHaveLength(1)
		})
	})

	test("without an injected wallet the page lists no account and refuses anything that needs one", async () => {
		const l1 = stackL1(TARGET, undefined)
		expect(l1.hasWallet).toBe(false)
		await expect(l1.accounts()).resolves.toEqual([])
		await expect(l1.chainId()).rejects.toMatchObject({ code: "NO_SENDER" })
		await expect(l1.requestAccounts()).rejects.toMatchObject({ code: "NO_SENDER" })
	})

	const SEPOLIA = { l1ChainId: 11155111, l1RpcUrl: "https://rpc.sepolia.example" }
	const SWITCH = { method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] }
	const ADD = {
		method: "wallet_addEthereumChain",
		params: [
			{
				chainId: "0xaa36a7",
				chainName: "Sepolia",
				nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
				rpcUrls: [SEPOLIA.l1RpcUrl],
			},
		],
	}
	const LOCAL_SWITCH = { method: "wallet_switchEthereumChain", params: [{ chainId: "0x7a69" }] }
	const CHAIN = { method: "eth_chainId" }
	const no = (code: number) => Object.assign(new Error(`refused ${code}`), { code })
	const mobile = (code: number) => Object.assign(new Error("Internal error"), { code: -32603, data: { originalError: { code } } })
	test.each([
		["switches a known chain", SEPOLIA, [null], "asked", [SWITCH]],
		[
			"adds an unknown chain with the build's own RPC, then switches",
			SEPOLIA,
			[no(4902), null, "0x1", null],
			"asked",
			[SWITCH, ADD, CHAIN, SWITCH],
		],
		["asks no second switch of a wallet the add already moved", SEPOLIA, [no(4902), null, "0xaa36a7"], "asked", [SWITCH, ADD, CHAIN]],
		[
			"reads MetaMask Mobile's nested 4902 as an unknown chain",
			SEPOLIA,
			[mobile(4902), null, "0xaa36a7"],
			"asked",
			[SWITCH, ADD, CHAIN],
		],
		["stops at the user's no to the switch, nested or not", SEPOLIA, [mobile(4001)], "declined", [SWITCH]],
		["stops at the user's no to the add", SEPOLIA, [no(4902), no(4001)], "declined", [SWITCH, ADD]],
		["never adds a local stack's loopback chain", TARGET, [no(4902)], "manual", [LOCAL_SWITCH]],
		["leaves a wallet that cannot switch to the user", SEPOLIA, [no(4200)], "manual", [SWITCH]],
	] as const)("a network switch %s", async (_, target, answers, outcome, requests) => {
		const seen: unknown[] = []
		const queue: unknown[] = [...answers]
		const w: InjectedWallet = {
			async request(a) {
				seen.push(a.params === undefined ? { method: a.method } : a)
				if (queue.length === 0) throw new Error(`${a.method} unexpected`)
				const next = queue.shift()
				if (next instanceof Error) throw next
				return next
			},
		}
		await expect(stackL1(target, w).switchChain()).resolves.toBe(outcome)
		expect(seen).toEqual(requests)
	})

	test("asking for accounts is eth_requestAccounts, which a wallet may answer with a prompt", async () => {
		const on = wallet(TARGET.l1ChainId)
		const asked = {
			...on.w,
			request: async (a: { method: string; params?: unknown }) => (a.method === "eth_requestAccounts" ? [SENDER] : on.w.request(a)),
		}
		const l1 = stackL1(TARGET, asked)
		expect(l1.hasWallet).toBe(true)
		await expect(l1.requestAccounts()).resolves.toEqual([SENDER])
	})
})
