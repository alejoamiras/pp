import { type Hex, parseTransaction } from "viem"
import { GuardError } from "./errors"

type Request = (args: { method: string; params?: unknown }, options?: { retryCount?: number }) => Promise<unknown>
type TransportLike = (args: never) => { request: Request }

/** The envelopes whose whole cost is value + gas limit × max fee (or price); a blob transaction pays blob gas besides. */
const PRICED_TYPES: readonly string[] = ["legacy", "eip2930", "eip1559"]

/**
 * The most a signed transaction can cost its sender: its value plus its gas limit at its max fee (or legacy price).
 * @throws GuardError `fees` for an envelope outside {@link PRICED_TYPES}, or one missing a nonce, gas limit or fee
 */
export function worstCost(raw: Hex): { nonce: number; wei: bigint } {
	const tx = parseTransaction(raw)
	if (!tx.type || !PRICED_TYPES.includes(tx.type))
		throw new GuardError("fees", `a ${tx.type} transaction's worst case is not priced here; only ${PRICED_TYPES.join(", ")} are`)
	const price = tx.maxFeePerGas ?? tx.gasPrice
	if (tx.nonce === undefined || tx.gas === undefined || price === undefined)
		throw new GuardError("fees", "a signed transaction without a nonce, gas limit or fee cannot be priced")
	return { nonce: tx.nonce, wei: (tx.value ?? 0n) + tx.gas * price }
}

/**
 * A run's worst case so far: the costliest send signed at each nonce, summed. Each call admits one signed send, which
 * raises its nonce's worst case at most, or refuses it when the sum would pass `capWei`.
 * @throws GuardError `fees`, for a send past the cap
 */
function costLedger(capWei: bigint): (raw: Hex) => void {
	const worst = new Map<number, bigint>()
	return (raw) => {
		const { nonce, wei } = worstCost(raw)
		const before = worst.get(nonce) ?? 0n
		if (wei <= before) return
		const total = [...worst.values()].reduce((a, b) => a + b, 0n) + wei - before
		if (total > capWei)
			throw new GuardError(
				"fees",
				`nonce ${nonce} would bring this run's worst-case L1 cost to ${total} wei, past its ${capWei} wei cap`,
			)
		worst.set(nonce, wei)
	}
}

/**
 * `transport` with every `eth_sendRawTransaction` held to one run's {@link costLedger} before it goes further, so a send
 * that would take the run's worst case past `capWei` is refused before any endpoint sees it.
 * @throws GuardError `fees`, from the request, for a send past the cap
 */
export function liabilityCapped<T extends TransportLike>(transport: T, capWei: bigint): T {
	const admit = costLedger(capWei)
	return ((args: never) => {
		const t = transport(args)
		const request: Request = (r, o) => {
			const raw = r.method === "eth_sendRawTransaction" && Array.isArray(r.params) ? r.params[0] : undefined
			if (typeof raw === "string") {
				try {
					admit(raw as Hex)
				} catch (e) {
					return Promise.reject(e)
				}
			}
			return t.request(r, o)
		}
		return { ...t, request }
	}) as T
}
