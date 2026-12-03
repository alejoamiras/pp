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
 * retry, which runs the handoff again). viem also falls back after `eth_sendTransaction`'s -32000 or
 * -32602, which may follow a broadcast: that next `wallet_sendTransaction` is answered here as a missing
 * method (-32601), so viem throws the wallet's first error, which names what the wallet saw. Any other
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
	const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code
	const heard = (method: string, err: unknown) => {
		if (TX_SENDS.has(method) && NO_SEND_METHOD.has(codeOf(err))) noSendMethod?.()
	}
	/** What the wallet's failure of `method` allows next: viem's retry after a missing method, or an answer to its fallback. */
	const failed = (method: string, err: unknown) => {
		heard(method, err)
		const code = codeOf(err)
		if (!retried && UNSUPPORTED.has(code)) [left, retried] = [1, true]
		else fallback = method === "eth_sendTransaction" && FALLS_BACK.has(code)
	}
	return {
		async request(args) {
			// Read once: a getter could answer the check with one method and the forward with another.
			const method = String(args.method)
			const forward = { method, params: args.params }
			if (isSendOrSign(method)) {
				admit(method)
				// A wallet that throws at the call rather than rejecting gets no retry and no fallback answer, though a
				// missing method is still its own word that it lacks one.
				let pending: Promise<unknown>
				try {
					pending = inner.request(forward)
				} catch (err) {
					heard(method, err)
					throw err
				}
				const answer = await pending.catch((err: unknown) => {
					failed(method, err)
					throw err
				})
				if (TX_SENDS.has(method) && !(typeof answer === "string" && isHash(answer)))
					throw mayHaveSent("The wallet answered the send without a transaction hash; it may have gone out.", "no-hash")
				return answer
			}
			if (READS.has(method)) return inner.request(forward)
			throw new ProviderError(4200, `${method} is not allowed here.`, { reason: "method-not-allowed" })
		},
	}
}
