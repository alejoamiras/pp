import { http, ResponseBodyTooLargeError, type Transport } from "viem"
import { recordingHeads, type ServedHeads } from "./discovery.ts"

/** viem's default cap on one answer's body, set on the transport too so the read below and viem's hold to one cap. */
const MAX_BODY_BYTES = 10 * 1024 * 1024

/**
 * How long one attempt at an Ethereum read may run, its body included. The largest honest answer on the discovery path
 * is one 10,000-block log window, the SDK's chunk: about 750 B of JSON per log, measured, so 30 s at 1 Mbit/s carries
 * about 5,000 logs in one window, against 42 (31 KB) in the testnet pool's largest; every other read is a few KB.
 */
export const L1_REQUEST_TIMEOUT_MS = 30_000

/**
 * The longest Retry-After, in seconds, that viem waits on before a retry. viem sleeps for whatever an error answer names
 * and the transport offers no hook on that wait, so the header is clamped here, before viem reads it; three retries then
 * add at most 15 s, where an honest rate limit naming an hour would hold the read, and every pass queued behind it.
 */
const MAX_RETRY_AFTER_S = 5

export type L1Timing = { timeout?: number; retryCount?: number; maxRetryAfterS?: number }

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
 * the body after it, so a body that stalls after its headers would hold the read, and every discovery pass queued behind
 * it, for good; read here, the body is inside that timeout, whose abort ends the read.
 */
function boundedFetch(maxRetryAfterS: number) {
	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const res = await fetch(input, init)
		const body = res.body ? await readBody(res as Response & { body: ReadableStream<Uint8Array> }) : null
		return new Response(body, { status: res.status, statusText: res.statusText, headers: clampRetryAfter(res.headers, maxRetryAfterS) })
	}
}

/**
 * The pool's Ethereum reads: viem's `http` at `url`, every wait on an answer bounded (its body within
 * {@link L1_REQUEST_TIMEOUT_MS}, a retry's Retry-After within 5 s), recording every head served into `heads`. `timing`
 * overrides those bounds and viem's retry count, for tests.
 */
export function l1Transport(url: string, heads: ServedHeads, timing: L1Timing = {}): Transport {
	const { timeout = L1_REQUEST_TIMEOUT_MS, retryCount, maxRetryAfterS = MAX_RETRY_AFTER_S } = timing
	const fetchFn = boundedFetch(maxRetryAfterS)
	return recordingHeads(http(url, { timeout, retryCount, fetchFn, maxResponseBodySize: MAX_BODY_BYTES }), heads)
}
