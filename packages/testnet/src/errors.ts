/** `e`'s class name when it is a plain identifier, else "Error": the fixed word a run prints, never an endpoint's own text. */
export function errorName(e: unknown): string {
	try {
		const name: unknown = e instanceof Error ? e.name : undefined
		return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "Error"
	} catch {
		// A throwing `name` getter prints nothing of its own.
		return "Error"
	}
}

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
 * refusal comes before it; of these, only `funds` (a live `fund`, `fund-sponsor`) and `fund-sponsor`'s
 * `journal` can follow a send.
 */
export const AFTER_KEY_READ = ["account", "balance", "env", "fees", "funds", "gas", "journal", "keys"] as const

let keysRead = false

/** Marks that this run now holds key material, read from the key file or the rehearsal's variables. */
export function markKeysRead(): void {
	keysRead = true
}

/** A refusal as the run prints it: one after the key read says so. */
export const refusalLine = (e: GuardError): string => `refused: ${e.message}${keysRead ? " (after the key read)" : ""}`
