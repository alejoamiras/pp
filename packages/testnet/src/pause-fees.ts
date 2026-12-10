/**
 * What `pause` signs at, and what it refuses to sign. Its fee estimate is held to an estimate ceiling, the 9 gwei
 * the guardian is funded for unless the operator raises it with `--estimate-ceiling-gwei`; a plain pause signs at
 * up to twice that and a replacement at up to four times. A pause that could still land goes out; one whose max fee
 * is below the next block's base fee, or whose cost passes the guardian's balance, is refused before it is signed.
 */
import { type BeforePauseSign, PauseRefusedError, type PauseSigning } from "@pp/bridge-core/deploy"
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
	return whole > PAUSE_CEILING_WEI ? whole : PAUSE_CEILING_WEI
}

const gwei = (wei: bigint) => `${formatGwei(wei)} gwei`
const highest = (a: bigint, b: bigint) => (a > b ? a : b)

/** How a refusal names `tx`, says what was not signed, and starts the rerun it names. */
function refusalWords(tx: PauseSigning) {
	return {
		at: `${tx.replacing ? `the replacement of ${tx.replacing.hash}` : "this pause"} at nonce ${tx.nonce}`,
		nothing: `${tx.resend ? "this send was not signed" : "nothing was signed"}, and entries may still be open`,
		// A resend went to a fresh nonce, which the manual branch that named the first send's would not reach.
		rerun: tx.resend
			? `rerun pause without --nonce, --replace or --pending, with ${CEILING_FLAG}`
			: `rerun pause with the same arguments and ${CEILING_FLAG}`,
	}
}

/**
 * The check `pause` runs before every signature, on a fresh `quote` of the next base fee: the max fee and tip within
 * the signed limit, the max fee at or above that next base fee, and the gas limit at that max fee within the
 * guardian's confirmed `balance`. That balance is the guardian's alone: a same-nonce replacement does not spend it
 * twice, but a send of its own still pending at an earlier nonce is not taken from it. A refusal names the numbers
 * and the ceiling to rerun with, the one whose signed max is the market's own price twice the next base fee and a
 * tip, enough for a replacement too.
 */
export function pauseCheck(o: { ceiling: bigint; quote: () => Promise<Quote>; balance: () => Promise<bigint> }): BeforePauseSign {
	return async (tx) => {
		const { at, nothing, rerun } = refusalWords(tx)
		const limit = tx.factor * o.ceiling
		const top = highest(tx.maxFeePerGas, tx.maxPriorityFeePerGas)
		// The balance read may retry; the quote goes last, so the base fee checked is the one nearest the signature.
		const balance = await o.balance()
		const { nextBaseFeePerGas: next, maxPriorityFeePerGas: tip } = await o.quote()
		const market = 2n * next + tip
		const raise = ceilingFor(top > limit ? highest(top, market) : market, tx.factor)
		const raised = `${rerun} ${formatGwei(raise)}, which signs at up to ${gwei(tx.factor * raise)}`
		if (top > limit)
			throw new PauseRefusedError(
				`${at} needs ${gwei(top)}, above the ${gwei(limit)} it signs at under a ${gwei(o.ceiling)} estimate ceiling; ${nothing}; ${raised}`,
			)
		if (tx.maxFeePerGas < next)
			throw new PauseRefusedError(
				`the next base fee is ${gwei(next)}, above the ${gwei(tx.maxFeePerGas)} max fee ${at} would sign at, so it could not land; ${nothing}; ${raised}; ${formatGwei(highest((next + tx.factor - 1n) / tx.factor, PAUSE_CEILING_WEI))} is the least that lands while the base fee holds`,
			)
		const cost = tx.gas * tx.maxFeePerGas
		const lower = o.ceiling > PAUSE_CEILING_WEI ? `, or rerun with a lower ${CEILING_FLAG}` : ""
		if (cost > balance)
			throw new PauseRefusedError(
				`${at} can cost ${formatEther(cost)} ETH (${tx.gas} gas at ${gwei(tx.maxFeePerGas)}), more than the guardian's ${formatEther(balance)} ETH; ${nothing}; fund the guardian${lower}`,
			)
	}
}
