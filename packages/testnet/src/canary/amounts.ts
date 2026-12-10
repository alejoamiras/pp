/** What one canary run moves, in base units of the target's asset, and the bounds the file must meet. */
import { GuardError } from "../errors"

/** Shields move this many base units when the file sets no `amounts.shield`. */
export const DEFAULT_SHIELD = 1n
/** Each exit, public and private, burns this many base units to the owner. */
export const EXIT_AMOUNT = 1n
/** The canary pays its own request this many base units from its public balance. */
export const REQUEST_AMOUNT = 1n

/**
 * The run's shield amount, refused unless the bridged amount funds every step: the unshield moves the
 * shield, the request's payment and the public exit's unit, and the private exit then spends a unit the
 * pool label still holds.
 * @throws GuardError `amounts`
 */
export function shieldOf(amounts: { bridge: bigint; shield?: bigint }): bigint {
	const shield = amounts.shield ?? DEFAULT_SHIELD
	const rest = 2n * EXIT_AMOUNT + REQUEST_AMOUNT
	if (shield < 1n || shield + rest > amounts.bridge)
		throw new GuardError("amounts", `amounts.shield ${shield} must lie in [1, amounts.bridge - ${rest}]`)
	return shield
}
