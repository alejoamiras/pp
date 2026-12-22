/**
 * `--until`: the time, in ms since the epoch, by which the canary must be done, for a host that stops then. Without it
 * every wait keeps its own budget. Times on Sepolia are the generation-7 canary reports', from before exits were co-signed.
 */
import { GuardError } from "../guards"
import { CanaryError } from "../report"

/**
 * What the settles need once an Outbox root covers the burns. Four settles without a co-signature took up to 91 s on
 * Sepolia and a co-signed pair 8.4 s on the local stack; no co-signed settle is measured on Sepolia.
 */
export const SETTLE_RESERVE_MS = 5 * 60_000
/**
 * What one burn needs from its proof to its checkpoint: an allowance of about 2.5 min on Sepolia, not a measurement (the
 * reports hold no proving time, and at most 67 s of inclusion and checkpoint for a burn).
 */
export const BURN_MS = 5 * 60_000
/** From the bridge's send to its claim: L1 finality (up to 17 min on Sepolia), then claimable, deploy and the claim. */
export const BRIDGE_TO_BURNS_MS = 25 * 60_000
/** The least time a run starts with: its preflight's waits, then what the bridge's gate asks for. */
export const RUN_MIN_LEFT_MS = 40 * 60_000
/** The least time a `--settle` starts with: its signer checks, a short epoch-proof wait and its settles. */
export const SETTLE_MIN_LEFT_MS = 10 * 60_000

/** `budgetMs`, or the time left before `until` when that is less; never below 0. */
export const capped = (until: number | undefined, budgetMs: number, now = Date.now()): number =>
	until === undefined ? budgetMs : Math.max(0, Math.min(budgetMs, until - now))

/** When the epoch-proof wait ends: all the time left but what the settles need, or else its own budget from now. */
export const epochProofDeadline = (until: number | undefined, budgetMs: number, now = Date.now()): number =>
	until === undefined ? now + budgetMs : until - SETTLE_RESERVE_MS

/**
 * Refuses a run or a `--settle` that starts with less than its minimum left.
 * @throws GuardError `until`
 */
export function refuseShortStart(until: number | undefined, kind: "run" | "settle", now = Date.now()): void {
	if (until === undefined) return
	const min = kind === "run" ? RUN_MIN_LEFT_MS : SETTLE_MIN_LEFT_MS
	if (until - now < min)
		throw new GuardError("until", `--until leaves ${Math.max(0, Math.round((until - now) / 1000))} s; a ${kind} needs ${min / 1000} s`)
}

/**
 * Refuses, before any key is read, a run whose preflight left less than the bridge and both burns need.
 * @throws GuardError `until`
 */
export function refuseShortBridge(until: number | undefined, now = Date.now()): void {
	const need = BRIDGE_TO_BURNS_MS + 2 * BURN_MS
	if (until === undefined || until - now >= need) return
	throw new GuardError(
		"until",
		`--until leaves ${Math.max(0, Math.round((until - now) / 1000))} s after the preflight; the bridge and both burns need ${need / 1000} s`,
	)
}

/**
 * Sends no bridge that could not reach both burns before `until`: once bridged, the value sits with a fresh account
 * only this process can spend.
 * @throws CanaryError `DEADLINE`
 */
export function gateBridge(until: number | undefined, now = Date.now()): void {
	const need = BRIDGE_TO_BURNS_MS + 2 * BURN_MS
	if (until === undefined || until - now >= need) return
	throw new CanaryError(
		"FAILED",
		"DEADLINE",
		`${Math.round((until - now) / 1000)} s left before --until; the bridge and both burns need ${need / 1000} s`,
	)
}

/**
 * Starts no burn that, with the `burns − 1` after it, could not reach its checkpoint before `until`: a burn cut off
 * mid-send is neither settled nor listed cleanly for a later `--settle`.
 * @throws CanaryError `DEADLINE`
 */
export function gateBurns(until: number | undefined, burns: number, now = Date.now()): void {
	if (until === undefined || until - now >= burns * BURN_MS) return
	throw new CanaryError(
		"FAILED",
		"DEADLINE",
		`${Math.round((until - now) / 1000)} s left before --until; ${burns} burn(s) need ${(burns * BURN_MS) / 1000} s`,
	)
}
