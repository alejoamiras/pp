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

/** Links of a cause chain read, and characters kept of each piece before the cut. */
const CHAIN = 8
const PIECE = 2 * MAX_LINE

/** viem's errors, matched by shape: another copy of viem builds the same fields on its own classes. */
type ViemShaped = { shortMessage: string; details?: unknown; status?: unknown; reason?: unknown; data?: unknown }
const viemShaped = (x: unknown): x is ViemShaped =>
	typeof x === "object" && x !== null && typeof (x as { shortMessage?: unknown }).shortMessage === "string"

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v.slice(0, PIECE).replace(/\s+/g, " ") : undefined)

function chainOf(e: unknown): unknown[] {
	const links: unknown[] = []
	for (let x = e; typeof x === "object" && x !== null && links.length < CHAIN; x = (x as { cause?: unknown }).cause) links.push(x)
	return links
}

/**
 * What viem keeps below its fixed summary line, from the first viem error along `e`'s cause chain that has
 * each: the HTTP status, a revert's reason, a custom error's name and the endpoint's own words. Never the
 * URL or the request.
 */
function viemFacts(e: unknown): [string, string][] {
	const links = chainOf(e).filter(viemShaped)
	const first = (f: (x: ViemShaped) => string | undefined) => links.map(f).find((v) => v !== undefined)
	const facts: [string, string | undefined][] = [
		["status", first((x) => (typeof x.status === "number" ? String(x.status) : undefined))],
		["reason", first((x) => text(x.reason))],
		["error", first((x) => text((x.data as { errorName?: unknown } | undefined)?.errorName))],
		["details", first((x) => text(x.details))],
	]
	// A reason means a standard Error(string) or Panic revert, whose error name adds nothing.
	const named = facts.filter((f): f is [string, string] => f[1] !== undefined)
	return named.some(([k]) => k === "reason") ? named.filter(([k]) => k !== "error") : named
}

/** `e`'s own first line, or viem's summary when `e` is viem's, then each viem fact the line does not already hold. */
function rawLine(e: unknown): string {
	const own: unknown = e instanceof Error ? e.message : e
	const message = typeof own === "string" ? own : String(own)
	const end = message.search(/[\r\n]/)
	const head = viemShaped(e) ? (text(e.shortMessage) ?? "") : (end < 0 ? message : message.slice(0, end)).slice(0, PIECE)
	const facts = viemFacts(e).filter(([, v]) => !head.includes(v))
	return [head, ...facts.map(([k, v]) => `${k}: ${v}`)].join("; ")
}

/**
 * The one line a run prints of `e`: its message's first line, or for a viem error viem's summary plus the
 * status, revert reason, custom error and details viem keeps below it. Loaded key values are redacted, every
 * character outside printable ASCII becomes "?", and the line is cut to {@link MAX_LINE}. An endpoint keeps
 * its words, never a control sequence or a second line.
 */
export function firstLine(e: unknown): string {
	let line: string
	try {
		line = rawLine(e)
	} catch {
		// A throwing getter or `toString` prints nothing of its own.
		return "?"
	}
	// Redacted before the cut, so a key that straddles it leaves no prefix.
	const cut = redact(line)
		.slice(0, MAX_LINE + 1)
		.replace(/[^\x20-\x7E]/g, "?")
	return cut.length > MAX_LINE ? `${cut.slice(0, MAX_LINE - 3)}...` : cut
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
