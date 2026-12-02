/** Errors this package composed in fixed words, which name no endpoint and echo no answer. */
const fixedWords = new WeakSet<Error>()

/** Marks `e`, whose message this package wrote in fixed words, as safe to log whole; returns it. */
export function fixed<E extends Error>(e: E): E {
	fixedWords.add(e)
	return e
}

const NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/
const CODE = /^-?\d{1,9}$|^[A-Za-z][A-Za-z0-9_]{0,39}$/

/** `read()`, or undefined when a getter on the way throws. */
function tryRead(read: () => unknown): unknown {
	try {
		return read()
	} catch {
		return undefined
	}
}

/** A numeric or identifier-shaped code from the error, its JSON-RPC cause, or its HTTP status. */
function codeOf(e: Error): string | undefined {
	const candidates = [
		tryRead(() => (e as { code?: unknown }).code),
		tryRead(() => ((e as { cause?: unknown }).cause as { code?: unknown } | undefined)?.code),
		tryRead(() => (e as { status?: unknown }).status),
	]
	for (const c of candidates) {
		if ((typeof c === "number" && Number.isSafeInteger(c)) || (typeof c === "string" && CODE.test(c))) return String(c)
	}
	return undefined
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
