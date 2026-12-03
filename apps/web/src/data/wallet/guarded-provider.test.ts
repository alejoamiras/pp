import { type BaseError, createWalletClient, custom, defineChain, InsufficientFundsError } from "viem"
import { describe, expect, test, vi } from "vitest"
import { hasWalletCode, isWalletRefusal, providerCode } from "../errors"
import { type Eip1193Provider, guardedProvider } from "./guarded-provider"

const SENDER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
const chain = defineChain({
	id: 31337,
	name: "local",
	nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
	rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
})

/** A wallet that records what reaches it; `onSend` decides how it answers `eth_sendTransaction`. */
function recordingWallet(onSend: () => unknown = () => `0x${"ab".repeat(32)}`) {
	const seen: string[] = []
	const wallet: Eip1193Provider = {
		async request({ method }) {
			seen.push(method)
			if (method === "eth_chainId") return "0x7a69"
			if (method === "eth_sendTransaction") return onSend()
			return `0x${"cd".repeat(32)}`
		},
	}
	return { wallet, seen }
}

const SEND_AND_SIGN = [
	"eth_sendTransaction",
	"wallet_sendTransaction",
	"eth_sendRawTransaction",
	"wallet_sendCalls",
	"eth_signTransaction",
	"eth_sign",
	"personal_sign",
	"eth_signTypedData",
	"eth_signTypedData_v4",
]

describe("the guarded EIP-1193 wrapper", () => {
	test("passes a signature through as the wallet gave it: only a send must answer with a transaction hash", async () => {
		const signature = `0x${"ef".repeat(65)}`
		const guarded = guardedProvider({ request: async () => signature }, () => {})
		expect(await guarded.request({ method: "personal_sign", params: [] })).toBe(signature)
	})

	test("forwards no send or sign method once the context changed, refusing each as a definitive no", async () => {
		const { wallet, seen } = recordingWallet()
		for (const method of SEND_AND_SIGN) {
			const guarded = guardedProvider(wallet, () => {
				throw new Error("changed")
			})
			await expect(guarded.request({ method, params: [] }), method).rejects.toMatchObject({ code: 4001 })
		}
		expect(seen).toEqual([])
	})

	const send = (guarded: Eip1193Provider) =>
		createWalletClient({ account: SENDER, chain, transport: custom(guarded) })
			.sendTransaction({ to: SENDER, value: 0n, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, nonce: 0 })
			.catch((e: unknown) => e)

	/** A wallet that answers every send with the error `code`, after which it may or may not have broadcast. */
	function failing(code: number) {
		const seen: string[] = []
		const wallet: Eip1193Provider = {
			async request({ method }) {
				seen.push(method)
				if (method === "eth_chainId") return "0x7a69"
				throw Object.assign(new Error("failed"), { code })
			},
		}
		return { wallet, sends: () => seen.filter((m) => m !== "eth_chainId") }
	}

	test("tells its caller only when the wallet itself answers a transaction send without the method", async () => {
		const heard: number[] = []
		for (const code of [-32601, -32004, 4200, 4001, -32000]) {
			const before = heard.length
			await send(
				guardedProvider(
					failing(code).wallet,
					() => {},
					() => heard.push(code),
				),
			)
			// viem asks again after -32601 and -32004, so the wallet's second answer is heard too; after -32000 the guard answers.
			expect(heard.length - before, String(code)).toBe(code === -32601 || code === -32004 ? 2 : code === 4200 ? 1 : 0)
		}
		const read = guardedProvider(
			failing(-32601).wallet,
			() => {},
			() => heard.push(0),
		)
		await read.request({ method: "eth_call", params: [] }).catch(() => {})
		expect(heard).not.toContain(0)
		// Thrown at the call: heard once, the same error reaches the caller, and the wallet is asked nothing more.
		const thrown = Object.assign(new Error("unsupported"), { code: 4200 })
		let sends = 0
		const atCall = guardedProvider(
			{
				request: (args) => {
					if (args.method !== "eth_sendTransaction") return Promise.resolve(null)
					sends++
					throw thrown
				},
			},
			() => {},
			() => heard.push(1),
		)
		await expect(atCall.request({ method: "eth_sendTransaction", params: [] })).rejects.toBe(thrown)
		await expect(atCall.request({ method: "eth_sendTransaction", params: [] })).rejects.toMatchObject({ code: 4100 })
		expect([heard.filter((h) => h === 1).length, sends]).toEqual([1, 1])
	})

	test.each([-32601, -32004])(
		"a wallet that throws %i at the call is asked once and not heard as lacking the send method, since viem's fallback then reads as one that may have sent",
		async (code) => {
			const seen: string[] = []
			const heard: number[] = []
			const wallet: Eip1193Provider = {
				request({ method }) {
					seen.push(method)
					if (method === "eth_chainId") return Promise.resolve("0x7a69")
					throw Object.assign(new Error("no such method"), { code })
				},
			}
			const err = await send(
				guardedProvider(
					wallet,
					() => {},
					() => heard.push(code),
				),
			)
			expect([seen.filter((m) => m !== "eth_chainId"), heard, providerCode(err)]).toEqual([["eth_sendTransaction"], [], 4100])
		},
	)

	test("reads a wallet error's code once, and an error whose code throws on reading reaches the caller as it came", async () => {
		// A code that reads -32000 and then -32601: acting on the first read, the guard answers viem's fallback itself.
		let reads = 0
		const shifting = Object.defineProperty(new Error("shifting"), "code", { get: () => (reads++ === 0 ? -32000 : -32601) })
		const seen: string[] = []
		const guard = guardedProvider(
			{
				request: ({ method }) => {
					seen.push(method)
					return Promise.reject(shifting)
				},
			},
			() => {},
			() => {},
		)
		await expect(guard.request({ method: "eth_sendTransaction", params: [] })).rejects.toBe(shifting)
		await guard.request({ method: "wallet_sendTransaction", params: [] }).catch(() => {})
		expect(seen).toEqual(["eth_sendTransaction"])
		const trap = Object.defineProperty(new Error("trap"), "code", {
			get: () => {
				throw new Error("the code getter")
			},
		})
		for (const atCall of [false, true]) {
			const trapped = guardedProvider(
				{
					request: () => {
						if (atCall) throw trap
						return Promise.reject(trap)
					},
				},
				() => {},
				() => {},
			)
			await expect(trapped.request({ method: "eth_sendTransaction", params: [] }), String(atCall)).rejects.toBe(trap)
		}
	})

	test.each([-32000, -32602])(
		"asks the wallet once: viem's wallet_sendTransaction fallback after eth_sendTransaction's %i reaches neither the wallet nor the handoff, and viem throws the wallet's own error",
		async (code) => {
			const assertCurrent = vi.fn()
			const { wallet, sends } = failing(code)
			const err = await send(guardedProvider(wallet, assertCurrent))
			expect(sends()).toEqual(["eth_sendTransaction"])
			expect(assertCurrent).toHaveBeenCalledTimes(1)
			expect(isWalletRefusal(err)).toBe(false)
			expect(hasWalletCode(err, code)).toBe(true)
			expect(providerCode(err)).toBe(null)
			expect(hasWalletCode(err, -32601)).toBe(false)
		},
	)

	test.each([
		["insufficient funds for gas * price + value", true],
		["nonce too low", false],
		["already known", false],
		["replacement transaction underpriced", false],
		["the node is unhappy", false],
	])("hands viem a -32000 wallet error reading %j as it came, so viem's own reading of it decides the class", async (message, funds) => {
		const wallet: Eip1193Provider = {
			async request({ method }) {
				if (method === "eth_chainId") return "0x7a69"
				throw Object.assign(new Error(message), { code: -32000 })
			},
		}
		const err = (await send(guardedProvider(wallet, () => {}))) as BaseError
		expect(err.walk((e) => e instanceof InsufficientFundsError) !== null).toBe(funds)
	})

	test.each([-32000, -32601])(
		"keeps its reading of a wallet that throws %i at the call rather than rejecting: one request, which may have sent",
		async (code) => {
			const seen: string[] = []
			const wallet: Eip1193Provider = {
				request({ method }) {
					if (method === "eth_chainId") return Promise.resolve("0x7a69")
					seen.push(method)
					throw Object.assign(new Error("failed"), { code })
				},
			}
			const err = await send(guardedProvider(wallet, () => {}))
			expect(seen).toEqual(["eth_sendTransaction"])
			expect(providerCode(err)).toBe(4100)
		},
	)

	test("answers only viem's fallback, the wallet_sendTransaction right after a send's -32000 or -32602, as a missing method, and only once", async () => {
		const answers = async (firstCode: number, next: string[], first = "eth_sendTransaction") => {
			const { wallet, sends } = failing(firstCode)
			const guarded = guardedProvider(wallet, () => {})
			await guarded.request({ method: first }).catch(() => {})
			const codes = []
			for (const method of next)
				codes.push(
					await guarded.request({ method }).then(
						() => null,
						(e: { code?: unknown }) => e.code,
					),
				)
			return { codes, sends: sends() }
		}
		expect(await answers(-32000, ["wallet_sendTransaction", "wallet_sendTransaction"])).toEqual({
			codes: [-32601, 4100],
			sends: ["eth_sendTransaction"],
		})
		expect((await answers(-32602, ["wallet_sendTransaction"])).codes).toEqual([-32601])
		for (const other of ["eth_sendTransaction", "personal_sign", "eth_sendRawTransaction"])
			expect((await answers(-32000, [other, "wallet_sendTransaction"])).codes, other).toEqual([4100, 4100])
		for (const code of [-32603, -32005, 4100, 4900, 4901])
			expect((await answers(code, ["wallet_sendTransaction"])).codes, String(code)).toEqual([4100])
		// viem falls back only from eth_sendTransaction.
		for (const first of ["wallet_sendTransaction", "personal_sign"])
			expect((await answers(-32000, ["wallet_sendTransaction"], first)).codes, first).toEqual([4100])
	})

	test.each([-32601, -32004])(
		"lets viem's retry through once after a wallet that lacks eth_sendTransaction (%i), running the handoff again",
		async (code) => {
			const assertCurrent = vi.fn()
			const { wallet, sends } = failing(code)
			await send(guardedProvider(wallet, assertCurrent))
			expect(sends()).toEqual(["eth_sendTransaction", "wallet_sendTransaction"])
			expect(assertCurrent).toHaveBeenCalledTimes(2)
			// A third request, whatever the second's answer, never reaches the wallet.
			const guarded = guardedProvider(wallet, assertCurrent)
			await guarded.request({ method: "eth_sendTransaction" }).catch(() => {})
			await guarded.request({ method: "wallet_sendTransaction" }).catch(() => {})
			await expect(guarded.request({ method: "wallet_sendTransaction" })).rejects.toMatchObject({ code: 4100 })
			expect(sends()).toHaveLength(4)
		},
	)

	test.each([null, "0x1234", { hash: `0x${"ab".repeat(32)}` }])(
		"reads a send the wallet answers with %j, not a transaction hash, as possibly sent",
		async (answer) => {
			const { wallet } = recordingWallet(() => answer)
			const err = await send(guardedProvider(wallet, () => {}))
			expect(isWalletRefusal(err)).toBe(false)
			expect(providerCode(err)).toBe(4100)
		},
	)

	test("refuses a method outside its allow-list and passes the reads viem needs", async () => {
		const { wallet, seen } = recordingWallet()
		const guarded = guardedProvider(wallet, () => {})
		for (const method of [
			"wallet_switchEthereumChain",
			"wallet_addEthereumChain",
			"eth_requestAccounts",
			"eth_subscribe",
			"wallet_grantPermissions",
		]) {
			await expect(guarded.request({ method }), method).rejects.toMatchObject({ code: 4200 })
		}
		expect(seen).toEqual([])
		for (const method of ["eth_chainId", "eth_call", "eth_estimateGas", "eth_getTransactionReceipt", "eth_getLogs"])
			await guarded.request({ method })
		expect(seen).toHaveLength(5)
	})
})
