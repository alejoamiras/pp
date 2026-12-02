/**
 * `load`, run once and kept once it fulfils. A call while an attempt runs shares it. A rejected attempt is
 * dropped before its callers see the rejection, so the next call runs `load` again: keeping a failure that may
 * not recur, such as a hashing backend that failed to start, would fail every later call until a reload.
 * `load` must not call the getter it backs, and a synchronous throw from it propagates and keeps nothing.
 */
export function onceFulfilled<T>(load: () => Promise<T>): () => Promise<T> {
	let attempt: Promise<T> | undefined
	return () => {
		attempt ??= load().catch((err: unknown) => {
			attempt = undefined
			throw err
		})
		return attempt
	}
}
