import { http, ResponseBodyTooLargeError, type Transport } from "viem"
import { recordingHeads, type ServedHeads } from "./discovery.ts"

/** viem's default cap on one answer's body, set on the transport too so the read below and viem's hold to one cap. */
const MAX_BODY_BYTES = 10 * 1024 * 1024

/**
 * `fetch`, resolving only once the whole body is read. viem clears its request timeout when `fetch` resolves and reads
 * the body after it, so a body that stalls after its headers would hold the read, and every discovery pass queued behind
 * it, for good; read here, the body is inside that timeout, whose abort ends the read below. Past viem's cap it throws
 * viem's own error. A null-body status has a null body by the Fetch standard, so it passes through as it came.
 */
async function bodyBoundFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const res = await fetch(input, init)
	if (res.body === null) return res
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
	return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
}

/**
 * The pool's Ethereum reads: viem's `http` at `url`, each answer's body read within the request timeout, recording every
 * head served into `heads`. `timing` overrides viem's timeout and retries, for tests.
 */
export function l1Transport(url: string, heads: ServedHeads, timing: { timeout?: number; retryCount?: number } = {}): Transport {
	return recordingHeads(http(url, { ...timing, fetchFn: bodyBoundFetch, maxResponseBodySize: MAX_BODY_BYTES }), heads)
}
