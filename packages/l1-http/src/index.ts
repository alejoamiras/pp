import { type HttpTransport, http, ResponseBodyTooLargeError } from "viem"

/** The cap on one answer's body, viem's own default, for every answer but a successful one to one `eth_getLogs` request. */
const MAX_BODY_BYTES = 10 * 1024 * 1024

/**
 * The cap on a successful answer to one `eth_getLogs` request: a full block's logs always fit. A scan splits a range
 * down to one block on the over-cap answer below, so one block's answer must fit or the scan cannot finish. A log
 * costs at least 375 + 375·topics + 8·(data bytes) gas; its compact JSON spends 2 bytes per data byte, 69 per topic and
 * about 360 on its other fields. Of the events the scans here read, the one with the most JSON per gas is the pool
 * vault's `Note` with an empty `bytes` (two topics, 64 data bytes): 1,637 gas for 630 bytes. A block of G gas therefore
 * answers at most G·630/1,637 bytes, 77 MB at Sepolia's 200M. 128 MiB holds that with 74% to spare, and a full block
 * up to a 348M gas limit; past that it must grow.
 */
export const MAX_LOGS_BODY_BYTES = 128 * 1024 * 1024

/**
 * The longest Retry-After, in seconds, that viem waits on before a retry. viem sleeps for whatever an error answer names
 * and the transport offers no hook on that wait, so the header is clamped here, before viem reads it; three retries then
 * add at most 15 s, where an honest rate limit naming an hour would hold the read, and every read queued behind it.
 */
const MAX_RETRY_AFTER_S = 5

/**
 * The widest `eth_getLogs` block range a log scan asks a pinned L1 endpoint for: the largest the keyless Sepolia gateway
 * was measured to serve on 2026-12-20. It refused 5,000 and 10,000 blocks with `-32602 invalid params`, a limit its
 * documentation does not list.
 */
export const L1_LOG_WINDOW = 1_000n

/** The `key` of every {@link boundedHttp} transport, kept by wrappers that spread the transport: a caller's pin reads it. */
export const BOUNDED_HTTP_KEY = "bounded-http"

export type BoundedHttpOptions = {
	/** How long one attempt may run, its body included, in ms. */
	timeout: number
	/** viem's retry count; viem's default (3) when absent. */
	retryCount?: number
	/** The bound on a retry's Retry-After, in seconds; 5 when absent. */
	maxRetryAfterS?: number
	/**
	 * `"error"` refuses every redirect: `fetch` rejects before a request reaches the target, which viem reads as an
	 * `HttpRequestError` and retries. `fetch`'s own `"follow"` when absent. `"manual"` is not offered: its opaque answer
	 * has status 0, which cannot be rebuilt as a `Response`.
	 */
	redirect?: "error" | "follow"
}

/** `headers`, with a Retry-After that viem reads as more than `maxS` seconds (any digit, then an integer parse) set to `maxS`. */
function clampRetryAfter(headers: Headers, maxS: number): Headers {
	const value = headers.get("retry-after")
	if (value === null || !/\d/.test(value) || !(Number.parseInt(value, 10) > maxS)) return headers
	const clamped = new Headers(headers)
	clamped.set("retry-after", String(maxS))
	return clamped
}

/**
 * What a successful `eth_getLogs` answer over the cap becomes: the JSON-RPC error a provider gives a log answer too
 * large to send. viem does not retry it, and the pool SDK splits the range on it, which no error raised here could make
 * it do: the SDK tests errors by the classes of its own copy of viem.
 */
const OVER_CAP_LOGS = {
	code: -32602,
	message: `eth_getLogs answer over the client's ${MAX_LOGS_BODY_BYTES / 1024 / 1024} MiB cap`,
}

/** The id of `body` when it is one JSON-RPC 2.0 `eth_getLogs` request with a number or string id; else undefined. */
function getLogsId(body: unknown): number | string | undefined {
	if (typeof body !== "string") return undefined
	try {
		const req = JSON.parse(body) as unknown
		if (typeof req !== "object" || req === null || Array.isArray(req)) return undefined
		const { jsonrpc, method, id } = req as { jsonrpc?: unknown; method?: unknown; id?: unknown }
		if (jsonrpc !== "2.0" || method !== "eth_getLogs") return undefined
		return typeof id === "number" || typeof id === "string" ? id : undefined
	} catch {
		return undefined
	}
}

/** Statuses in 200–599 whose answer has no body: a Response built with one, even empty, throws. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304])

/**
 * The whole body, refused as viem refuses it: an announced length past `cap` before reading, else at `cap`. An
 * abort of `signal` cancels the read itself, so the bound holds even where a runtime leaves the body open on abort, and
 * rejects with the signal's reason, which viem reads as its timeout. An abort that lands before or during the cancel
 * of an over-cap body rejects with that reason too, never with the cap's error, which an `eth_getLogs` answer would
 * turn into a range-limit error answer.
 */
async function readBody(
	res: Response & { body: ReadableStream<Uint8Array> },
	cap: number,
	signal?: AbortSignal | null,
): Promise<Uint8Array<ArrayBuffer>> {
	const announced = res.headers.get("content-length")
	if (announced && Number(announced) > cap) {
		await res.body.cancel(signal?.reason).catch(() => {})
		signal?.throwIfAborted()
		throw new ResponseBodyTooLargeError({ maxSize: cap, size: Number(announced) })
	}
	const reader = res.body.getReader()
	const stop = () => void reader.cancel(signal?.reason).catch(() => {})
	// An abort before this point fires no listener.
	if (signal?.aborted) stop()
	signal?.addEventListener("abort", stop, { once: true })
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		signal?.throwIfAborted()
		for (;;) {
			const { done, value } = await reader.read()
			signal?.throwIfAborted()
			if (done) break
			size += value.byteLength
			if (size > cap) {
				await reader.cancel(signal?.reason).catch(() => {})
				signal?.throwIfAborted()
				throw new ResponseBodyTooLargeError({ maxSize: cap, size })
			}
			chunks.push(value)
		}
	} finally {
		signal?.removeEventListener("abort", stop)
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
 * good; read here, the body is inside that timeout, whose abort ends the read. A Retry-After past `maxRetryAfterS` is
 * clamped to it. A body past 10 MiB is refused, except a successful answer to one JSON-RPC 2.0 `eth_getLogs` request,
 * which may reach {@link MAX_LOGS_BODY_BYTES} and past that becomes a -32602 error answer with its id; the request is
 * read from a string `init.body`, as viem's `http` passes it. For a viem `http` that {@link boundedHttp} cannot build,
 * as another copy of viem's: its `fetchFn`, with any `maxResponseBodySize` of its own at least that cap.
 */
export function boundedFetch(maxRetryAfterS = MAX_RETRY_AFTER_S) {
	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const res = await fetch(input, init)
		const meta = { status: res.status, statusText: res.statusText, headers: clampRetryAfter(res.headers, maxRetryAfterS) }
		if (res.body === null || NULL_BODY_STATUSES.has(res.status)) {
			await res.body?.cancel().catch(() => {})
			return new Response(null, meta)
		}
		// Only a successful answer can be the range's fault: an error status keeps the small cap and viem's backoff.
		const logsId = res.ok ? getLogsId(init?.body) : undefined
		const cap = logsId === undefined ? MAX_BODY_BYTES : MAX_LOGS_BODY_BYTES
		try {
			return new Response(await readBody(res as Response & { body: ReadableStream<Uint8Array> }, cap, init?.signal), meta)
		} catch (e) {
			if (logsId === undefined || !(e instanceof ResponseBodyTooLargeError)) throw e
			return Response.json({ jsonrpc: "2.0", id: logsId, error: OVER_CAP_LOGS })
		}
	}
}

/**
 * viem's `http` at `url` with every wait on an answer bounded: each attempt, its body included, within `timeout`; a body
 * within 10 MiB, or {@link MAX_LOGS_BODY_BYTES} for a successful `eth_getLogs` answer, refused on its announced length
 * before any of it is read; a retry's Retry-After within `maxRetryAfterS`. Every answer with a status in 200–599
 * reaches viem as viem's own fetch would have delivered it, so viem's errors and retries are unchanged, but for one: a
 * successful `eth_getLogs` answer over its cap reaches it as a -32602 error answer, which viem does not retry and a log
 * scan can split its range on. A read that never answers
 * fails after `retryCount + 1` timeouts and viem's backoff between them (about 4 × `timeout` + 1 s at the defaults); a
 * retry after an error answer that names a Retry-After waits up to `maxRetryAfterS` instead of the backoff.
 *
 * Two limits. A per-request `signal` (viem's `request(args, { signal })`) replaces viem's timer, so such a read is
 * bounded by that signal alone. An answer whose status lies outside 200–599 cannot be rebuilt as a Response; it reaches
 * viem as an `HttpRequestError` without its status, which viem retries.
 */
export function boundedHttp(url: string, o: BoundedHttpOptions): HttpTransport {
	const { timeout, retryCount, maxRetryAfterS = MAX_RETRY_AFTER_S, redirect } = o
	return http(url, {
		key: BOUNDED_HTTP_KEY,
		timeout,
		retryCount,
		fetchFn: boundedFetch(maxRetryAfterS),
		// viem applies one cap to every method, to the body boundedFetch has already held to that method's cap.
		maxResponseBodySize: MAX_LOGS_BODY_BYTES,
		...(redirect && { fetchOptions: { redirect } }),
	})
}
