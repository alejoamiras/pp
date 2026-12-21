import type { Timer } from "./ports"
import type { SignerWatch } from "./signer-verdict"

/** The waits before each automatic re-check of an unreachable signer; the last repeats. */
export const RECOVERY_STEPS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000]

const waitAt = (step: number) => RECOVERY_STEPS_MS[Math.min(step, RECOVERY_STEPS_MS.length - 1)] as number

/**
 * Re-checks the signer on its own while the verdict is `unreachable` and the page is active, one wait at a time, and
 * waits longer after each failed re-check; a verdict the pin gave waits for Check again. A pass, from any caller, ends
 * the waits and starts the next transient verdict at the first step. Inactive (hidden, signed out), nothing waits; on
 * activation the wait of the current step starts again.
 */
export function signerRecovery(watch: SignerWatch, timer: Timer): { setActive(on: boolean): void; stop(): void } {
	let active = false
	let step = 0
	let waiting: AbortController | null = null
	let running = false

	const cancel = () => {
		waiting?.abort()
		waiting = null
	}

	function reconcile() {
		const v = watch.verdict()
		if (v === null) step = 0
		if (!active || v?.kind !== "unreachable") return cancel()
		if (waiting !== null || running) return
		const mine = new AbortController()
		waiting = mine
		void timer.sleep(waitAt(step), mine.signal).then(async (elapsed) => {
			if (waiting !== mine || !elapsed) return
			waiting = null
			running = true
			await watch.check()
			running = false
			if (watch.verdict()?.kind === "unreachable") step++
			reconcile()
		})
	}

	const unsubscribe = watch.subscribe(reconcile)
	return {
		setActive(on) {
			active = on
			reconcile()
		},
		stop() {
			active = false
			unsubscribe()
			cancel()
		},
	}
}
