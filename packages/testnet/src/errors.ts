/** `e`'s class name: the fixed word a run prints for a failed read, never an endpoint's own text. */
export const errorName = (e: unknown): string => (e instanceof Error ? e.name : "Error")

/** Refusals carry the guard's name, so a caller and a test can tell which check stopped the run. */
export class GuardError extends Error {
	override readonly name = "GuardError"
	constructor(
		readonly guard: string,
		detail: string,
	) {
		super(`${guard}: ${detail}`)
	}
}

/**
 * The refusals that can come after a run first holds key material, as the README lists them. Every other
 * refusal comes before it; of these, only a live `fund`'s `funds` can follow a send.
 */
export const AFTER_KEY_READ = ["account", "balance", "env", "fees", "funds", "gas", "journal", "keys"] as const

let keysRead = false

/** Marks that this run now holds key material, read from the key file or the rehearsal's variables. */
export function markKeysRead(): void {
	keysRead = true
}

/** A refusal as the run prints it: one after the key read says so. */
export const refusalLine = (e: GuardError): string => `refused: ${e.message}${keysRead ? " (after the key read)" : ""}`
