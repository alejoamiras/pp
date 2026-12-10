/**
 * How every keyed L1 send on Sepolia is priced. An endpoint's `eth_maxPriorityFeePerGas` is no guide
 * there: both of ours answer 2 wei while full blocks pay thousands, and viem's default, that tip under 1.2
 * times the base fee, loses every full block and is priced out after two of them. Typed structurally over
 * a bare EIP-1193 `request`, so a caller on any viem copy uses it.
 */

/** An EIP-1193 request function, as every viem client carries one. */
export type Rpc = { request(args: { method: string; params?: unknown }): Promise<unknown> }

export type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

/** The cap on an operational send's max fee: a root post, a seed, an open, a canary's send, a top-up. */
export const OPS_FEE_CAP_WEI = 1_000_000_000n

/** Blocks of fee history an estimate reads: about four minutes of Sepolia. */
export const FEE_HISTORY_BLOCKS = 20
/** The reward percentile read of each block: the cheap end of what it included. */
export const TIP_PERCENTILE = 25
/**
 * The lowest tip a send offers. It is at or above the median tip of 95 % of the 654 full blocks among
 * the 7,168 Sepolia blocks to 2026-12-05, and costs 0.0000001 ETH at 100,000 gas.
 */
export const MIN_TIP_WEI = 1_000_000n
/**
 * The highest tip a send offers, the 9 gwei a guardian is funded to pause through: a send whose max fee
 * no cap bounds (the pool deploy's after forge) pays no more for priority than a pause can.
 */
export const MAX_TIP_WEI = 9_000_000_000n
/** The max fee holds this many times the next block's base fee: about six full blocks of +12.5 % each. */
const BASE_HEADROOM = 2n

/** A send that cannot be priced under its caller's cap; nothing was signed. */
export class FeeCapError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "FeeCapError"
	}
}

const max = (a: bigint, b: bigint) => (a > b ? a : b)
const min = (a: bigint, b: bigint) => (a < b ? a : b)

/** A JSON-RPC quantity, or undefined for anything else. */
function quantity(v: unknown): bigint | undefined {
	return typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : undefined
}

/**
 * The next block's base fee and each block's tip at {@link TIP_PERCENTILE} from an `eth_feeHistory` answer.
 * @throws Error when the answer carries no next base fee
 */
function readHistory(answer: unknown): { base: bigint; tips: bigint[] } {
	const h = (typeof answer === "object" && answer !== null ? answer : {}) as { baseFeePerGas?: unknown; reward?: unknown }
	const bases = Array.isArray(h.baseFeePerGas) ? h.baseFeePerGas : []
	const base = quantity(bases.at(-1))
	if (base === undefined) throw new Error("the endpoint's eth_feeHistory answer carries no next base fee")
	const rewards = Array.isArray(h.reward) ? h.reward : []
	const tips = rewards.map((r: unknown) => (Array.isArray(r) ? quantity(r[0]) : undefined)).filter((t) => t !== undefined)
	return { base, tips }
}

const median = (xs: readonly bigint[]): bigint => {
	const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
	return s[Math.floor(s.length / 2)] ?? 0n
}

/**
 * What a price above the cap does: `refuse` signs nothing, so no send goes out with its headroom or tip
 * cut short; `clamp` holds the max fee to the cap, for a send that must go out whatever the price, and
 * which, when the fee history cannot be read, prices from the next base fee the latest block implies at
 * the lowest tip.
 */
export type OverCap = "refuse" | "clamp"

const feeHistory = async (rpc: Rpc) =>
	readHistory(
		await rpc.request({ method: "eth_feeHistory", params: [`0x${FEE_HISTORY_BLOCKS.toString(16)}`, "latest", [TIP_PERCENTILE]] }),
	)

/**
 * The base fee EIP-1559 sets for the block after one of `base` that used `used` of `limit` gas: up to an eighth
 * more past half full, as much less below it.
 */
export function nextBaseFee(base: bigint, used: bigint, limit: bigint): bigint {
	const target = limit / 2n
	if (target === 0n || used === target) return base
	if (used > target) return base + max((base * (used - target)) / target / 8n, 1n)
	return base - (base * (target - used)) / target / 8n
}

/**
 * The next block's base fee as the latest block implies it, with no tips, for a send that must go out when
 * `failed` was the fee history's answer.
 * @throws `failed` when the latest block carries no base fee, gas used or gas limit
 */
async function latestBase(rpc: Rpc, failed: unknown): Promise<{ base: bigint; tips: bigint[] }> {
	const block = await rpc.request({ method: "eth_getBlockByNumber", params: ["latest", false] })
	const h = (typeof block === "object" && block !== null ? block : {}) as {
		baseFeePerGas?: unknown
		gasUsed?: unknown
		gasLimit?: unknown
	}
	const [base, used, limit] = [quantity(h.baseFeePerGas), quantity(h.gasUsed), quantity(h.gasLimit)]
	if (base === undefined || used === undefined || limit === undefined) throw failed
	return { base: nextBaseFee(base, used, limit), tips: [] }
}

/** Fees priced from one fee reading, with the next block's base fee they were priced against. */
export type Quote = Fees & { nextBaseFeePerGas: bigint }

/**
 * Fees for a send in the next block. The tip is the median, over the last {@link FEE_HISTORY_BLOCKS}
 * blocks, of each block's {@link TIP_PERCENTILE}th-percentile tip, held between {@link MIN_TIP_WEI} and
 * {@link MAX_TIP_WEI}; the max fee is {@link BASE_HEADROOM} times the next block's base fee plus that tip.
 * Over `cap`, `over` decides; a clamped tip never exceeds the max fee.
 * @throws FeeCapError when that max fee is above `cap` and `over` is `refuse`
 * @throws Error when the fee history fails or carries no next base fee, and, under `clamp`, the latest
 *   block carries no base fee, gas used or gas limit either
 */
export async function l1Quote(rpc: Rpc, cap: bigint, over: OverCap = "refuse"): Promise<Quote> {
	const { base, tips } = await feeHistory(rpc).catch((e: unknown) => (over === "clamp" ? latestBase(rpc, e) : Promise.reject(e)))
	const tip = min(MAX_TIP_WEI, max(MIN_TIP_WEI, median(tips)))
	const price = base * BASE_HEADROOM + tip
	if (price > cap && over === "refuse")
		throw new FeeCapError(
			`a send now takes a max fee of ${price} wei (twice the next base fee of ${base} wei, plus a ${tip} wei tip), above its cap of ${cap} wei`,
		)
	const maxFeePerGas = min(cap, price)
	return { maxFeePerGas, maxPriorityFeePerGas: min(tip, maxFeePerGas), nextBaseFeePerGas: base }
}

/** {@link l1Quote}'s fees alone. */
export async function l1FeesPerGas(rpc: Rpc, cap: bigint, over: OverCap = "refuse"): Promise<Fees> {
	const { maxFeePerGas, maxPriorityFeePerGas } = await l1Quote(rpc, cap, over)
	return { maxFeePerGas, maxPriorityFeePerGas }
}

/** 1.25 times `x` and 1 wei more: strictly higher, and above every client's replacement bump (geth's is 10 %). */
const bump = (x: bigint) => (x * 5n) / 4n + 1n

/**
 * Fees that replace a pending send priced `pending`: each field the larger of `fresh`'s and a bump of
 * `pending`'s, so both are strictly higher, with the max fee held to `cap`.
 * @throws FeeCapError when outbidding `pending`'s max fee needs more than `cap`
 */
export function outbid(pending: Fees, fresh: Fees, cap: bigint): Fees {
	const floor = bump(pending.maxFeePerGas)
	if (floor > cap)
		throw new FeeCapError(`replacing a send priced ${pending.maxFeePerGas} wei needs ${floor} wei, above this send's cap of ${cap} wei`)
	const maxFeePerGas = min(cap, max(fresh.maxFeePerGas, floor))
	return { maxFeePerGas, maxPriorityFeePerGas: min(maxFeePerGas, max(fresh.maxPriorityFeePerGas, bump(pending.maxPriorityFeePerGas))) }
}

/**
 * A viem chain's `fees`, so every send it prepares and every `estimateFeesPerGas` on it is priced by
 * {@link l1FeesPerGas} under `cap` and `over`, each quote handed to `onQuote` as it is read. Fee fields a
 * request already carries are kept; a legacy send pays the max fee as its price.
 * @throws FeeCapError as {@link l1FeesPerGas} does, before anything is signed
 */
export function l1ChainFees(cap: bigint, over: OverCap = "refuse", onQuote?: (q: Quote) => void) {
	return {
		async estimateFeesPerGas(args: { client: Rpc; request?: Partial<Fees> | undefined; type: string }) {
			const fees = await l1Quote(args.client, cap, over)
			onQuote?.(fees)
			if (args.type === "legacy") return { gasPrice: fees.maxFeePerGas }
			return {
				maxFeePerGas: args.request?.maxFeePerGas ?? fees.maxFeePerGas,
				maxPriorityFeePerGas: args.request?.maxPriorityFeePerGas ?? fees.maxPriorityFeePerGas,
			}
		},
	}
}
