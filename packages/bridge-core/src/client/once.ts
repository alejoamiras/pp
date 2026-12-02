/**
 * `load`, run once and kept once it fulfils. A call while an attempt runs shares it. A rejected attempt is
 * dropped, so the next call runs `load` again: keeping a failure that may not recur, such as a hashing
 * backend that failed to start, would fail every later call until a reload. A synchronous throw from
 * `load` reads as a rejection.
 */
export function onceFulfilled<T>(load: () => Promise<T>): () => Promise<T> {
	let attempt: Promise<T> | undefined
	return () => {
		if (attempt !== undefined) return attempt
		const current: Promise<T> = (async () => load())().catch((err: unknown) => {
			if (attempt === current) attempt = undefined
			throw err
		})
		attempt = current
		return current
	}
}
