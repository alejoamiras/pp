/**
 * A deny-by-default EIP-1193 wrapper for the wallet client of one send: the first send or sign method
 * runs `assertCurrent` first, allow-listed reads pass, and anything else is refused.
 * `wallet_sendTransaction` counts as a send because viem 2.57.1 falls back to it, with the same
 * calldata, when a provider answers `eth_sendTransaction` with -32000, -32601, -32602 or -32004.
 */
import { isHash } from "viem"
import { ProviderError } from "../errors"

export interface Eip1193Provider {
	request(args: { method: string; params?: unknown }): Promise<unknown>
}

const SEND_OR_SIGN: ReadonlySet<string> = new Set([
	"eth_sendTransaction",
	"wallet_sendTransaction",
	"eth_sendRawTransaction",
	"wallet_sendCalls",
	"eth_signTransaction",
	"eth_sign",
	"personal_sign",
])

/** What viem's simulate, estimate, write and receipt paths read. */
const READS: ReadonlySet<string> = new Set([
	"eth_accounts",
	"eth_blockNumber",
	"eth_call",
	"eth_chainId",
	"eth_estimateGas",
	"eth_feeHistory",
	"eth_gasPrice",
	"eth_getBalance",
	"eth_getBlockByHash",
	"eth_getBlockByNumber",
	"eth_getCode",
	"eth_getLogs",
	"eth_getStorageAt",
	"eth_getTransactionByHash",
	"eth_getTransactionCount",
	"eth_getTransactionReceipt",
	"eth_maxPriorityFeePerGas",
	"net_version",
])

export const isSendOrSign = (method: string): boolean => SEND_OR_SIGN.has(method) || method.startsWith("eth_signTypedData")

const TX_SENDS: ReadonlySet<string> = new Set(["eth_sendTransaction", "wallet_sendTransaction", "eth_sendRawTransaction"])

/** The wallet does not have the method, so it did nothing; trusted as its own 4001 is. */
const UNSUPPORTED: ReadonlySet<unknown> = new Set([-32601, -32004])

/** The wallet's own answers to a transaction send that say it has no such method, 4200 included. */
const NO_SEND_METHOD: ReadonlySet<unknown> = new Set([-32601, -32004, 4200])

/** The codes after which viem asks again with `wallet_sendTransaction`, though the first send may have gone out. */
const FALLS_BACK: ReadonlySet<unknown> = new Set([-32000, -32602])

/** Past the handoff, so never a 4001: every caller reads a 4001 as proof that nothing went out. */
const mayHaveSent = (message: string, reason: string) => new ProviderError(4100, message, { reason })

/**
 * A refusal at the handoff is a definitive no before broadcast (4001), so a caller that keeps a journal
 * restores its record; a method off the list is unsupported (4200). One send or sign request reaches
 * the wallet, and one more only after the wallet answered the first that it lacks the method (viem's
 * retry, which runs the handoff again); a wallet that throws at the call gets neither a retry nor a fallback
 * answer, so viem's next request reads as one that may have sent. viem also falls back after `eth_sendTransaction`'s -32000 or -32602, which may follow a
 * broadcast: that next `wallet_sendTransaction` is answered here as a missing method (-32601), so viem
 * throws the wallet's first error, which names what the wallet saw. Any other
 * second request is refused without reaching it, and like a send answered with anything but a
 * transaction hash, reads as one that may have gone out (4100). `noSendMethod` hears each time the wallet
 * itself answers a transaction send without the method; the guard's own answers never call it.
 */
export function guardedProvider(inner: Eip1193Provider, assertCurrent: () => void, noSendMethod?: () => void): Eip1193Provider {
	let left = 1
	let retried = false
	let fallback = false
	/** Throws unless `method` may reach the wallet now, and counts it when it may. */
	const admit = (method: string) => {
		const answersFallback = fallback && method === "wallet_sendTransaction"
		fallback = false
		if (answersFallback)
			throw new ProviderError(-32601, "Not forwarded: the wallet was already asked for this send.", { reason: "fallback" })
		if (left === 0) throw mayHaveSent("This send was already asked of the wallet; it may have gone out.", "second-send")
		left--
		try {
			assertCurrent()
		} catch {
			throw new ProviderError(4001, "The wallet context changed; nothing was sent.", { reason: "context-changed" })
		}
	}
	/** Read once per error, since a getter could answer each read differently; one that throws reads as none, so the wallet's error still reaches the caller. */
	const codeOf = (err: unknown): unknown => {
		try {
			return (err as { code?: unknown } | null)?.code
		} catch {
			return undefined
		}
	}
	const heard = (method: string, code: unknown) => {
		if (TX_SENDS.has(method) && NO_SEND_METHOD.has(code)) noSendMethod?.()
	}
	/** What the wallet's failure of `method` allows next: viem's retry after a missing method, or an answer to its fallback. */
	const failed = (method: string, code: unknown) => {
		heard(method, code)
		if (!retried && UNSUPPORTED.has(code)) [left, retried] = [1, true]
		else fallback = method === "eth_sendTransaction" && FALLS_BACK.has(code)
	}
	/** The wallet's answer to a send or sign request, each failure heard as it comes. */
	const ask = (forward: { method: string; params: unknown }): Promise<unknown> => {
		const { method } = forward
		let pending: Promise<unknown>
		try {
			pending = inner.request(forward)
		} catch (err) {
			// viem falls back after a thrown -32601 or -32004, and that reads as a send that may have gone out, so
			// only a thrown 4200, after which viem asks nothing more, is heard as the wallet lacking the method.
			const code = codeOf(err)
			if (!UNSUPPORTED.has(code)) heard(method, code)
			throw err
		}
		return pending.catch((err: unknown) => {
			failed(method, codeOf(err))
			throw err
		})
	}
	return {
		async request(args) {
			// Read once: a getter could answer the check with one method and the forward with another.
			const method = String(args.method)
			const forward = { method, params: args.params }
			if (isSendOrSign(method)) {
				admit(method)
				const answer = await ask(forward)
				if (TX_SENDS.has(method) && !(typeof answer === "string" && isHash(answer)))
					throw mayHaveSent("The wallet answered the send without a transaction hash; it may have gone out.", "no-hash")
				return answer
			}
			if (READS.has(method)) return inner.request(forward)
			throw new ProviderError(4200, `${method} is not allowed here.`, { reason: "method-not-allowed" })
		},
	}
}
