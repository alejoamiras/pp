import { type HttpTransport, http, ResponseBodyTooLargeError } from "viem"

/** viem's default cap on one answer's body, set on the transport too so the read below and viem's hold to one cap. */
const MAX_BODY_BYTES = 10 * 1024 * 1024

/**
 * The longest Retry-After, in seconds, that viem waits on before a retry. viem sleeps for whatever an error answer names
 * and the transport offers no hook on that wait, so the header is clamped here, before viem reads it; three retries then
 * add at most 15 s, where an honest rate limit naming an hour would hold the read, and every read queued behind it.
 */
const MAX_RETRY_AFTER_S = 5

/** The `key` of every {@link boundedHttp} transport, kept by wrappers that spread the transport: a caller's pin reads it. */
export const BOUNDED_HTTP_KEY = "bounded-http"

export type BoundedHttpOptions = {
	/** How long one attempt may run, its body included, in ms. */
	timeout: number
	/** viem's retry count; viem's default (3) when absent. */
	retryCount?: number
	/** The bound on a retry's Retry-After, in seconds; 5 when absent. */
	maxRetryAfterS?: number
}

/** `headers`, with a Retry-After that viem reads as more than `maxS` seconds (any digit, then an integer parse) set to `maxS`. */
function clampRetryAfter(headers: Headers, maxS: number): Headers {
	const value = headers.get("retry-after")
	if (value === null || !/\d/.test(value) || !(Number.parseInt(value, 10) > maxS)) return headers
	const clamped = new Headers(headers)
	clamped.set("retry-after", String(maxS))
	return clamped
}

/** The whole body, refused as viem refuses it: an announced length past the cap before reading, else at the cap. */
async function readBody(res: Response & { body: ReadableStream<Uint8Array> }): Promise<Uint8Array<ArrayBuffer>> {
	const announced = res.headers.get("content-length")
	if (announced && Number(announced) > MAX_BODY_BYTES) {
		await res.body.cancel().catch(() => {})
		throw new ResponseBodyTooLargeError({ maxSize: MAX_BODY_BYTES, size: Number(announced) })
	}
	const reader = res.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > MAX_BODY_BYTES) {
			await reader.cancel().catch(() => {})
			throw new ResponseBodyTooLargeError({ maxSize: MAX_BODY_BYTES, size })
		}
		chunks.push(value)
	}
	const body = new Uint8Array(size)
	let at = 0
	for (const c of chunks) {
		body.set(c, at)
		at += c.byteLength
	}
	return body
}

/**
 * `fetch`, resolving only once the whole body is read. viem clears its request timeout when `fetch` resolves and reads
 * the body after it, so a body that stalls after its headers would hold the read, and every read queued behind it, for
 * good; read here, the body is inside that timeout, whose abort ends the read.
 */
function boundedFetch(maxRetryAfterS: number) {
	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const res = await fetch(input, init)
		const body = res.body ? await readBody(res as Response & { body: ReadableStream<Uint8Array> }) : null
		return new Response(body, { status: res.status, statusText: res.statusText, headers: clampRetryAfter(res.headers, maxRetryAfterS) })
	}
}

/**
 * viem's `http` at `url` with every wait on an answer bounded: each attempt, its body included, within `timeout`; a body
 * within 10 MiB, refused on its announced length before any of it is read; a retry's Retry-After within
 * `maxRetryAfterS`. Every answer it lets through reaches viem as viem's own fetch would have delivered it, so viem's
 * errors and retries are unchanged. A read that never answers fails after at most `retryCount + 1` timeouts and the
 * waits between them.
 */
export function boundedHttp(url: string, o: BoundedHttpOptions): HttpTransport {
	const { timeout, retryCount, maxRetryAfterS = MAX_RETRY_AFTER_S } = o
	return http(url, {
		key: BOUNDED_HTTP_KEY,
		timeout,
		retryCount,
		fetchFn: boundedFetch(maxRetryAfterS),
		maxResponseBodySize: MAX_BODY_BYTES,
	})
}
