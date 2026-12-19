/** Errors in fixed words, which name no endpoint and echo no answer: this package's own, and others it marked. */
const fixedWords = new WeakSet<Error>()

/** Marks `e`, whose message is in fixed words, as safe to log whole; returns it. */
export function fixed<E extends Error>(e: E): E {
	fixedWords.add(e)
	return e
}

const NAME = /^[A-Za-z]{1,64}$/

/** Connection failures' codes from Node, Bun and undici, the only string codes logged: any other string could carry text. */
const RUNTIME_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"ETIMEDOUT",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EPIPE",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ConnectionRefused",
	"ConnectionClosed",
	"FailedToOpenSocket",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"ABORT_ERR",
])

/** `read()`, or undefined when a getter on the way throws. */
function tryRead(read: () => unknown): unknown {
	try {
		return read()
	} catch {
		return undefined
	}
}

/** A safe-integer code from the error, its JSON-RPC cause or its HTTP status, else a known runtime code on the error. */
function codeOf(e: Error): string | undefined {
	const numbers = [
		tryRead(() => (e as { code?: unknown }).code),
		tryRead(() => ((e as { cause?: unknown }).cause as { code?: unknown } | undefined)?.code),
		tryRead(() => (e as { status?: unknown }).status),
	]
	for (const c of numbers) if (typeof c === "number" && Number.isSafeInteger(c)) return String(c)
	const own = numbers[0]
	return typeof own === "string" && RUNTIME_CODES.has(own) ? own : undefined
}

/**
 * A rejection as a log line may carry it: the message of an error marked {@link fixed}, else `client <class>` with its
 * code when it has one. A client's text is withheld because the Aztec node client puts the host's URL and the
 * answer's body into it, and viem the URL and the request; that URL can carry a key. Never throws.
 */
export function errorText(e: unknown): string {
	if (!(e instanceof Error)) return "a rejection that is not an Error"
	if (fixedWords.has(e)) return e.message
	const name = tryRead(() => e.name)
	const code = codeOf(e)
	return `client ${typeof name === "string" && NAME.test(name) ? name : "error"}${code === undefined ? "" : `, code ${code}`}`
}
