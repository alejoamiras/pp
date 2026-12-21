/**
 * `p` with a no-op rejection handler attached now. A test that holds a promise across other awaits before it asserts the
 * outcome otherwise leaves a rejection that lands in between unhandled; `p` itself still rejects for that assertion.
 */
export function handled<T>(p: Promise<T>): Promise<T> {
	p.catch(() => {})
	return p
}
