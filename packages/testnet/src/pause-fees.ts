/**
 * What `pause` signs at, and what it refuses to sign. Its fee estimate is held to an estimate ceiling, the 9 gwei
 * the guardian is funded for unless the operator raises it with `--estimate-ceiling-gwei`; a plain pause signs at
 * up to twice that and a replacement at up to four times. A pause that could still land goes out; one whose max fee
 * is below the next block's base fee, or whose cost passes the guardian's balance, is refused before it is signed.
 */
import { type BeforePauseSign, PauseRefusedError } from "@pp/bridge-core/deploy"
import type { Quote } from "@pp/pp-env/l1-fees"
import { formatEther, formatGwei, parseGwei } from "viem"
import { GuardError } from "./errors"
import { PAUSE_CEILING_WEI } from "./funding"

export const CEILING_FLAG = "--estimate-ceiling-gwei"

const GWEI = 1_000_000_000n
/** A plain number of gwei, to the wei: no sign, exponent or digit past the ninth decimal. */
const DECIMAL_GWEI = /^\d+(\.\d{1,9})?$/

/**
 * The estimate ceiling `value` names, or {@link PAUSE_CEILING_WEI} when absent; it only raises the default.
 * @throws GuardError `argv` for anything but a decimal number of gwei at or above the default
 */
export function estimateCeiling(value: string | undefined): bigint {
	if (value === undefined) return PAUSE_CEILING_WEI
	if (!DECIMAL_GWEI.test(value)) throw new GuardError("argv", `${CEILING_FLAG} takes a decimal number of gwei, such as 40 or 12.5`)
	const wei = parseGwei(value)
	if (wei < PAUSE_CEILING_WEI)
		throw new GuardError("argv", `${CEILING_FLAG} only raises the ${formatGwei(PAUSE_CEILING_WEI)} gwei default, not ${value}`)
	return wei
}

/** The most a plain pause and a replacement sign at under `ceiling`: pauseEntries' factors of its estimate. */
export const signedLimits = (ceiling: bigint) => ({ plain: 2n * ceiling, replacement: 4n * ceiling })

/** The least whole-gwei estimate ceiling, never under the default, under which `factor` times it reaches `wei`. */
const ceilingFor = (wei: bigint, factor: bigint) => {
	const need = (wei + factor - 1n) / factor
	const whole = ((need + GWEI - 1n) / GWEI) * GWEI
	return formatGwei(whole > PAUSE_CEILING_WEI ? whole : PAUSE_CEILING_WEI)
}

const gwei = (wei: bigint) => `${formatGwei(wei)} gwei`
const NOTHING = "nothing was signed, and entries may still be open"

/**
 * The check `pause` runs before every signature: the max fee and tip within the signed limit, the max fee at or
 * above the next base fee of the latest quote (`quote`, the reading the estimate came from), and the gas limit at
 * that max fee within the guardian's confirmed balance (`balance`, which a same-nonce replacement does not spend
 * twice). Each refusal names the numbers and what to rerun with.
 */
export function pauseCheck(o: { ceiling: bigint; quote: () => Promise<Quote>; balance: () => Promise<bigint> }): BeforePauseSign {
	return async (tx) => {
		const what = tx.replacing ? `the replacement of ${tx.replacing.hash}` : "this pause"
		const rerun = `rerun pause with the same arguments and ${CEILING_FLAG}`
		const limit = tx.factor * o.ceiling
		const top = tx.maxFeePerGas > tx.maxPriorityFeePerGas ? tx.maxFeePerGas : tx.maxPriorityFeePerGas
		if (top > limit)
			throw new PauseRefusedError(
				`${what} at nonce ${tx.nonce} needs ${gwei(top)}, above the ${gwei(limit)} it signs at under a ${gwei(o.ceiling)} estimate ceiling; ${NOTHING}; ${rerun} ${ceilingFor(top, tx.factor)}`,
			)
		const quote = await o.quote()
		const next = quote.nextBaseFeePerGas
		// The ceiling that names it is the market's own estimate, which then keeps its headroom over the next base fee.
		if (tx.maxFeePerGas < next)
			throw new PauseRefusedError(
				`the next base fee is ${gwei(next)}, above the ${gwei(tx.maxFeePerGas)} max fee ${what} at nonce ${tx.nonce} would sign at, so it could not land; ${NOTHING}; ${rerun} ${ceilingFor(2n * next + quote.maxPriorityFeePerGas, 1n)}`,
			)
		const cost = tx.gas * tx.maxFeePerGas
		const balance = await o.balance()
		if (cost > balance)
			throw new PauseRefusedError(
				`${what} at nonce ${tx.nonce} can cost ${formatEther(cost)} ETH (${tx.gas} gas at ${gwei(tx.maxFeePerGas)}), more than the guardian's ${formatEther(balance)} ETH; ${NOTHING}; fund the guardian${o.ceiling > PAUSE_CEILING_WEI ? `, or rerun with a lower ${CEILING_FLAG}` : ""}`,
			)
	}
}
