import { redact } from "./redact"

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

/** The longest line a run prints of an error's own words. */
const MAX_LINE = 500

/**
 * The first line of `e`'s message (or of `e` as text) as a run may print it: loaded key values redacted, every
 * character outside printable ASCII replaced by "?", and cut to {@link MAX_LINE}. An endpoint keeps its words,
 * never a control sequence or a second line.
 */
export function firstLine(e: unknown): string {
	let text: string
	try {
		const raw: unknown = e instanceof Error ? e.message : e
		text = typeof raw === "string" ? raw : String(raw)
	} catch {
		// A throwing getter or `toString` prints nothing of its own.
		return "?"
	}
	const end = text.search(/[\r\n]/)
	// Redacted before the cut, so a key that straddles it leaves no prefix.
	const line = redact(end < 0 ? text : text.slice(0, end))
		.slice(0, MAX_LINE + 1)
		.replace(/[^\x20-\x7E]/g, "?")
	return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 3)}...` : line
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
