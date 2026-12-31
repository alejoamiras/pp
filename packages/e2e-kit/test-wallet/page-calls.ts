/**
 * What the `full` profile answers a page's simulations. A simulation's answer carries what its calls asked of the
 * account's keys, and a profile's the witnesses that hold them, so a page that could simulate a spend would learn its
 * notes' nullifiers before anything is sent. The page simulates only the preflight's payload and profiles nothing; a
 * batch reaches the same checks, since the SDK's `batch` calls each method on the wallet. The wallet's own simulation
 * of a spend it builds does not come through here.
 */
import { NO_FROM } from "@aztec-labs/aztec.js/account"
import type { ProfileOptions, SimulateOptions } from "@aztec-labs/aztec.js/wallet"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { preflightPayload } from "@pp/bridge-core/ragequit-payload"
import { wireOf } from "./spend-sends"

export const SIMULATION_REFUSED = "test wallet: a page simulates only the preflight's payload"
export const PROFILE_REFUSED = "test wallet: a page profiles no transaction"

/**
 * Whether a page's simulation is the preflight's: exactly `preflightPayload()`, from one of `held`, with no other
 * option set, so no override, scope or fee setting rides along.
 */
export async function isPreflight(payload: ExecutionPayload, opts: SimulateOptions, held: readonly AztecAddress[]): Promise<boolean> {
	const set = Object.entries(opts).filter(([, v]) => v !== undefined)
	if (set.length !== 1 || set[0]![0] !== "from") return false
	const { from } = opts
	if (from === NO_FROM || !held.some((a) => a.equals(from))) return false
	try {
		return (await wireOf(payload)) === (await wireOf(await preflightPayload()))
	} catch {
		return false
	}
}

/** The page's simulation, answered by `simulate` once it is the preflight's (`isPreflight`). */
export async function pageSimulation<T>(
	payload: ExecutionPayload,
	opts: SimulateOptions,
	held: () => Promise<readonly AztecAddress[]>,
	simulate: () => Promise<T>,
): Promise<T> {
	if (!(await isPreflight(payload, opts, await held()))) throw new Error(SIMULATION_REFUSED)
	return simulate()
}

/** A page's profile of any transaction: never answered. */
export const pageProfile = (_payload: ExecutionPayload, _opts: ProfileOptions): Promise<never> => Promise.reject(new Error(PROFILE_REFUSED))
