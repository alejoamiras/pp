/** What one canary run moves, in base units of the target's asset, and the bound the file must meet. */
import { GuardError } from "../errors"

/** The screened private exit burns this many base units to the owner; the ragequit burns the rest. */
export const EXIT_AMOUNT = 1n

/**
 * Refuses a bridged amount that leaves the ragequit nothing after the screened exit.
 * @throws GuardError `amounts`
 */
export function assertBridgeAmount(amounts: { bridge: bigint }): void {
	if (amounts.bridge <= EXIT_AMOUNT)
		throw new GuardError(
			"amounts",
			`amounts.bridge must exceed ${EXIT_AMOUNT}: the screened exit takes ${EXIT_AMOUNT}, the ragequit the rest`,
		)
}
