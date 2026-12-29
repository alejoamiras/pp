import { BaseError, type HttpTransport, HttpRequestError, http, ResponseBodyTooLargeError, RpcRequestError } from "viem"
import { jittered, type Pace, pause, paceOf, RATE_LIMIT_FIRST_WAIT_MS } from "./pace.ts"

/** The cap on one answer's body, viem's own default, for every answer but a 2xx one to a one-block `eth_getLogs`. */
const MAX_BODY_BYTES = 10 * 1024 * 1024

/**
 * The cap on a 2xx answer to an `eth_getLogs` request for one block, named by a `blockHash` or by equal hex `fromBlock`
 * and `toBlock`: a full block's logs always fit. A wider range keeps 10 MiB, and a scan splits it on the over-cap
 * answer below down to one block, so one block's answer must fit or the scan cannot finish. A log costs at least
 * 375 + 375·topics + 8·(data bytes) gas, and a block's logs cost at most its gas limit in all, since no refund exceeds
 * the gas spent earning it. In compact JSON with geth's fields, each at its widest below 2^32 blocks, 2^32 s of timestamp,
 * 2^16 transactions and 2^20 logs a block, a log takes at most 2 bytes per data byte, 69 per topic and 370 more, its
 * separator included. Of the events the splitting scans read, `LeafInserted` and `LeafUpdated` (one topic, 96 data
 * bytes) give the most JSON per gas: 1,518 gas for at most 631 bytes. A block of G gas therefore answers at most
 * G·631/1,518 bytes and a few dozen for the envelope, 83.1 MB at Sepolia's 200M, which 128 MiB holds with 60% to spare.
 * The cap must grow if the gas limit passes 322M, if a scan reads an event with more JSON per gas or no topic filter,
 * if an endpoint's JSON is not compact or adds fields to each log, or if LOG gas is repriced down.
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

/**
 * How long after a read's first attempt a read the endpoint refuses for its rate (HTTP 429, or a JSON-RPC error with code
 * 429) may still be asked again. viem's own three retries span about 1.05 s; on 2026-12-23 a keyless Sepolia gateway's
 * refusals outlasted them, and a claim failed at whichever of its reads met one, three presses in a row.
 */
export const RATE_LIMIT_BUDGET_MS = 15_000

/**
 * The JSON-RPC methods that change nothing, the only ones asked again on a rate refusal. A send is never asked again
 * here: a refusal is no proof that its transaction was not taken.
 */
const READS: ReadonlySet<string> = new Set([
	"eth_blockNumber",
	"eth_call",
	"eth_chainId",
	"eth_estimateGas",
	"eth_feeHistory",
	"eth_gasPrice",
	"eth_getBalance",
	"eth_getBlockByHash",
	"eth_getBlockByNumber",
	"eth_getCode",
	"eth_getLogs",
	"eth_getProof",
	"eth_getStorageAt",
	"eth_getTransactionByHash",
	"eth_getTransactionCount",
	"eth_getTransactionReceipt",
	"eth_maxPriorityFeePerGas",
	"net_version",
	"web3_clientVersion",
])

/** The `key` of every {@link boundedHttp} transport, kept by wrappers that spread the transport: a caller's pin reads it. */
export const BOUNDED_HTTP_KEY = "bounded-http"

export type BoundedHttpOptions = {
	/** How long one attempt may run, its body included, in ms. */
	timeout: number
	/** viem's retry count; viem's default (3) when absent. */
	retryCount?: number
	/** The bound on a retry's Retry-After, in seconds; 5 when absent. */
	maxRetryAfterS?: number
	/** How long a rate-refused read may still be asked again, in ms; {@link RATE_LIMIT_BUDGET_MS} when absent, 0 never. */
	rateLimitBudgetMs?: number
	/**
	 * `"error"` refuses every redirect: `fetch` rejects before a request reaches the target, which viem reads as an
	 * `HttpRequestError` and retries. `fetch`'s own `"follow"` when absent. `"manual"` is not offered: its opaque answer
	 * has status 0, which cannot be rebuilt as a `Response`.
	 */
	redirect?: "error" | "follow"
}

/** The seconds a Retry-After names: its digits, or the time left until the HTTP date it names; `undefined` for anything else. */
function retryAfterSeconds(value: string): number | undefined {
	const v = value.trim()
	if (/^\d+$/.test(v)) return Number.parseInt(v, 10)
	const at = Date.parse(v)
	return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : undefined
}

/**
 * `headers`, with a Retry-After as digits alone, at most `maxS`, or none when it names no time. viem reads the header
 * with an integer parse, which turns an HTTP date into NaN and so a wait of none at all.
 */
function clampRetryAfter(headers: Headers, maxS: number): Headers {
	const value = headers.get("retry-after")
	if (value === null) return headers
	const seconds = retryAfterSeconds(value)
	const clamped = new Headers(headers)
	if (seconds === undefined) clamped.delete("retry-after")
	else if (String(Math.min(seconds, maxS)) !== value) clamped.set("retry-after", String(Math.min(seconds, maxS)))
	else return headers
	return clamped
}

/**
 * What a successful `eth_getLogs` answer over `cap` becomes: the JSON-RPC error a provider gives a log answer too
 * large to send. viem does not retry it, and the pool SDK splits the range on it, which no error raised here could make
 * it do: the SDK tests errors by the classes of its own copy of viem.
 */
const overCapLogs = (cap: number) => ({ code: -32602, message: `eth_getLogs answer over the client's ${cap / 1024 / 1024} MiB cap` })

/** A block number as viem's `http` sends it; a tag, which the node resolves, is not one. */
const QUANTITY = /^0x[0-9a-f]{1,16}$/i
const HASH = /^0x[0-9a-f]{64}$/i

/** Whether an `eth_getLogs` filter names one block: a `blockHash` alone, or equal hex `fromBlock` and `toBlock`. */
function namesOneBlock(filter: unknown): boolean {
	if (typeof filter !== "object" || filter === null) return false
	const { blockHash, fromBlock, toBlock } = filter as { blockHash?: unknown; fromBlock?: unknown; toBlock?: unknown }
	if (blockHash !== undefined)
		return typeof blockHash === "string" && HASH.test(blockHash) && fromBlock === undefined && toBlock === undefined
	if (typeof fromBlock !== "string" || typeof toBlock !== "string") return false
	return QUANTITY.test(fromBlock) && QUANTITY.test(toBlock) && BigInt(fromBlock) === BigInt(toBlock)
}

/** `body` read as one JSON-RPC 2.0 `eth_getLogs` request with a number or string id, else undefined. */
function logsRequest(body: unknown): { id: number | string; oneBlock: boolean } | undefined {
	if (typeof body !== "string") return undefined
	try {
		const req = JSON.parse(body) as unknown
		if (typeof req !== "object" || req === null || Array.isArray(req)) return undefined
		const { jsonrpc, method, id, params } = req as { jsonrpc?: unknown; method?: unknown; id?: unknown; params?: unknown }
		if (jsonrpc !== "2.0" || method !== "eth_getLogs") return undefined
		if (typeof id !== "number" && typeof id !== "string") return undefined
		return { id, oneBlock: Array.isArray(params) && params.length === 1 && namesOneBlock(params[0]) }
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
 * `res`, which has no body, as a Response; refused past 10 MiB on its announced length, as viem refuses it against a cap
 * that {@link boundedHttp} raises.
 */
async function emptyAnswer(res: Response, meta: ResponseInit): Promise<Response> {
	await res.body?.cancel().catch(() => {})
	const announced = Number(res.headers.get("content-length"))
	if (announced > MAX_BODY_BYTES) throw new ResponseBodyTooLargeError({ maxSize: MAX_BODY_BYTES, size: announced })
	return new Response(null, meta)
}

/** Whether `body`, a request as viem's `http` sends it, is one JSON-RPC call to a method in {@link READS}. */
function isReadRequest(body: unknown): boolean {
	if (typeof body !== "string") return false
	try {
		const req = JSON.parse(body) as unknown
		if (typeof req !== "object" || req === null || Array.isArray(req)) return false
		const { method } = req as { method?: unknown }
		return typeof method === "string" && READS.has(method)
	} catch {
		return false
	}
}

/**
 * A read's refusal for rate as an HTTP 429 that viem reads as an `HttpRequestError` keeping its status and headers, the
 * body's first 1,000 characters as text under `error`. viem keeps neither for a body it can read as a JSON-RPC error, and an empty body labelled
 * JSON fails its parse without them, so the Retry-After would be lost and the answer would not read as a 429.
 */
function rateRefusal(text: string, meta: { headers: Headers }): Response {
	const headers = new Headers(meta.headers)
	headers.delete("content-length")
	return new Response(JSON.stringify({ error: text.slice(0, 1_000) }), { status: 429, statusText: "Too Many Requests", headers })
}

/** A read's 429, its body read within the small cap, as {@link rateRefusal} gives it. */
async function readRefusal(res: Response, meta: { headers: Headers }, signal?: AbortSignal | null): Promise<Response> {
	const body =
		res.body === null
			? new Uint8Array()
			: await readBody(res as Response & { body: ReadableStream<Uint8Array> }, MAX_BODY_BYTES, signal)
	return rateRefusal(new TextDecoder().decode(body), meta)
}

/**
 * `fetch`, resolving only once the whole body is read. viem clears its request timeout when `fetch` resolves and reads
 * the body after it, so a body that stalls after its headers would hold the read, and every read queued behind it, for
 * good; read here, the body is inside that timeout, whose abort ends the read. A Retry-After is read as digits or an
 * HTTP date and clamped to `maxRetryAfterS`, and one that names no time is dropped. A read's 429, whatever its body,
 * reaches viem as an `HttpRequestError` with the status and the headers; a send's 429 keeps its body. A body past
 * 10 MiB is refused, but for a 2xx answer to one JSON-RPC 2.0 `eth_getLogs` request: its cap is
 * {@link MAX_LOGS_BODY_BYTES} when the request names one block, whatever JSON-RPC answer the body holds, and past its
 * cap it becomes a -32602 error answer with the request's id. The request is read from a string `init.body`, as viem's
 * `http` passes it. For a viem `http` that {@link boundedHttp} cannot build, as another copy of viem's: its
 * `fetchFn`, with any `maxResponseBodySize` of its own at least {@link MAX_LOGS_BODY_BYTES}, and a timeout long enough
 * to carry that many bytes. A viem without that setting has no cap to match: every refusal here, an answer with no body
 * past 10 MiB included, reaches it as its `HttpRequestError`. A read waits for its endpoint's pace before it is sent,
 * within the attempt's timeout, and its refusal for rate, an HTTP 429 or a JSON-RPC 429 in a 2xx body of at most 4 KiB,
 * moves that pace for every read to the URL (see `Pace`); a send neither waits nor moves it.
 */
export function boundedFetch(maxRetryAfterS = MAX_RETRY_AFTER_S) {
	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const pace = isReadRequest(init?.body) ? paceOf(urlOf(input)) : undefined
		const sentAt = pace ? await pace.ready(init?.signal) : 0
		const res = await fetch(input, init)
		const meta = { status: res.status, statusText: res.statusText, headers: clampRetryAfter(res.headers, maxRetryAfterS) }
		// A send's refusal keeps its body, so viem reads the same error from it and retries it no more than it did.
		if (!pace) return answerOf(res, meta, init)
		if (res.status === 429) {
			pace.refused(sentAt, retryAfterHeaderMs(meta.headers))
			return readRefusal(res, meta, init?.signal)
		}
		let inside = false
		const answer = await answerOf(res, meta, init, (body) => {
			inside = res.ok && refusesInside(body)
		})
		if (inside) pace.refused(sentAt, retryAfterHeaderMs(meta.headers))
		else if (res.ok) pace.answered(sentAt)
		return answer
	}
}

/** The URL a fetch asks, as the key of its endpoint's pace. */
const urlOf = (input: string | URL | Request): string => (typeof input === "object" && "method" in input ? input.url : String(input))

/** Whether `body`, a successful answer's, is one JSON-RPC error with code 429: a refusal for rate inside a 200. */
function refusesInside(body: Uint8Array): boolean {
	if (body.byteLength > 4_096) return false
	try {
		const answer = JSON.parse(new TextDecoder().decode(body)) as { error?: { code?: unknown } } | null
		return answer?.error?.code === 429
	} catch {
		return false
	}
}

/** `res` as {@link boundedFetch} hands any answer but a read's 429 to viem, its body, once read whole, shown to `seen`. */
async function answerOf(
	res: Response,
	meta: ResponseInit & { headers: Headers },
	init?: RequestInit,
	seen?: (body: Uint8Array) => void,
): Promise<Response> {
	if (res.body === null || NULL_BODY_STATUSES.has(res.status)) return emptyAnswer(res, meta)
	// Only a successful answer can be the range's fault: an error status keeps the small cap and viem's backoff.
	const logs = res.ok ? logsRequest(init?.body) : undefined
	const cap = logs?.oneBlock ? MAX_LOGS_BODY_BYTES : MAX_BODY_BYTES
	try {
		const body = await readBody(res as Response & { body: ReadableStream<Uint8Array> }, cap, init?.signal)
		seen?.(body)
		return new Response(body, meta)
	} catch (e) {
		if (logs === undefined || !(e instanceof ResponseBodyTooLargeError)) throw e
		return Response.json({ jsonrpc: "2.0", id: logs.id, error: overCapLogs(cap) })
	}
}

/** Whether `err` is an endpoint's refusal for rate: an HTTP 429, or a JSON-RPC error whose code is 429, in its chain. */
function isRateRefusal(err: unknown): boolean {
	if (!(err instanceof BaseError)) return false
	return err.walk((e) => (e instanceof HttpRequestError && e.status === 429) || (e instanceof RpcRequestError && e.code === 429)) !== null
}

/** The wait, in ms, that a Retry-After names, digits alone as `boundedFetch` leaves it; 0 for none. */
function retryAfterHeaderMs(headers: Headers | undefined): number {
	const value = headers?.get("retry-after")
	return typeof value === "string" && /^\d+$/.test(value) ? Number.parseInt(value, 10) * 1000 : 0
}

/** The wait, in ms, that the refusal's Retry-After names; 0 for none. */
function retryAfterMs(err: unknown): number {
	const http = err instanceof BaseError ? err.walk((e) => e instanceof HttpRequestError) : null
	return http instanceof HttpRequestError ? retryAfterHeaderMs(http.headers) : 0
}

/**
 * The wait before asking a refused read again: its own doubling and Retry-After, or its endpoint's pace when that ends
 * later; `undefined` when `err` is no rate refusal, or the wait is not a finite number or ends past the budget.
 */
function waitAfter(err: unknown, wait: number, start: number, budgetMs: number, pace: Pace): number | undefined {
	if (!isRateRefusal(err)) return undefined
	const next = Math.max(retryAfterMs(err), jittered(wait), pace.left())
	return Number.isFinite(next) && performance.now() - start + next <= budgetMs ? next : undefined
}

/** A transport's `request`, as viem builds it for one client. */
type RpcRequest = ReturnType<HttpTransport>["request"]

/**
 * `r` through `request`, asked again after each rate refusal, one request at a time, after a jittered doubling wait or
 * the refusal's Retry-After when longer, while that wait ends within `budgetMs` of the read's start; the last refusal is
 * then thrown as viem threw it. The first round keeps viem's own retries and their bound, since viem's transport has no
 * per-status retry switch, so a refused read ends within the longer of that round and `budgetMs`, plus one attempt.
 * Every later attempt is a single request, so the endpoint is asked once per wait, and none before its pace allows.
 * viem's `dedupe` joins identical reads within one attempt only: after a refusal each caller waits and asks on its own.
 * viem keeps no headers for a JSON-RPC 429 inside a 200, so only the pace, which `boundedFetch` moves on its answer,
 * waits out its Retry-After. The budget governs when a wait may start: a page that sleeps during one may ask once more
 * when it wakes.
 */
async function readWithin(request: RpcRequest, r: Parameters<RpcRequest>[0], o: Parameters<RpcRequest>[1], budgetMs: number, pace: Pace) {
	const start = performance.now()
	let options = o
	for (let wait = RATE_LIMIT_FIRST_WAIT_MS; ; wait *= 2) {
		const outcome = await request(r, options).then(
			(value) => ({ value }),
			(err: unknown) => ({ err }),
		)
		if ("value" in outcome) return outcome.value
		const next = waitAfter(outcome.err, wait, start, budgetMs, pace)
		if (next === undefined) throw outcome.err
		await pause(next, o?.signal)
		options = { ...o, retryCount: 0 }
	}
}

/** `inner`, with each read in {@link READS} asked as {@link readWithin} asks it; every other method passes as it was. */
function rateLimitTolerant(inner: HttpTransport, budgetMs: number, pace: Pace): HttpTransport {
	return ((args) => {
		const t = inner(args)
		const request = ((r, o) =>
			budgetMs > 0 && READS.has(r.method) ? readWithin(t.request, r, o, budgetMs, pace) : t.request(r, o)) as RpcRequest
		return { ...t, request }
	}) as HttpTransport
}

/**
 * viem's `http` at `url` with every wait on an answer bounded: each attempt, its body included, within `timeout`; a body
 * within 10 MiB, or {@link MAX_LOGS_BODY_BYTES} for a 2xx answer to a one-block `eth_getLogs`, refused on its announced
 * length before any of it is read; a retry's Retry-After within `maxRetryAfterS`. Every answer with a status in 200–599
 * reaches viem as viem's own fetch would have delivered it, so viem's errors and retries are unchanged, but for a read's
 * refusal for rate, which reaches viem as a 429 with its headers (see {@link boundedFetch}), and for 2xx answers to an
 * `eth_getLogs`: one to a one-block request is read up to its larger cap, a JSON-RPC error included, and
 * one over its cap reaches viem as a -32602 error answer, which viem does not retry and a log scan can split its range
 * on. A read that never answers fails after `retryCount + 1` timeouts and viem's
 * backoff between them (about 4 × `timeout` + 1 s at the defaults); a retry after an error answer that names a
 * Retry-After waits up to `maxRetryAfterS` instead of the backoff. A read refused for rate past viem's retries is asked
 * again, one request at a time, while each wait ends within `rateLimitBudgetMs` of its start (15 s at the default), so it
 * fails within the longer of viem's round and that budget, plus one attempt, unless the page sleeps during a wait; a send
 * is not. Every read, viem's own retries included, waits for the pace this endpoint's URL shares with every other client
 * in the realm, which its refusals for rate move out (see {@link boundedFetch}).
 *
 * Two limits. A per-request `signal` (viem's `request(args, { signal })`) replaces viem's timer, so such a read is
 * bounded by that signal alone. An answer whose status lies outside 200–599 cannot be rebuilt as a Response; it reaches
 * viem as an `HttpRequestError` without its status, which viem retries.
 */
export function boundedHttp(url: string, o: BoundedHttpOptions): HttpTransport {
	const { timeout, retryCount, maxRetryAfterS = MAX_RETRY_AFTER_S, rateLimitBudgetMs = RATE_LIMIT_BUDGET_MS, redirect } = o
	const transport = http(url, {
		key: BOUNDED_HTTP_KEY,
		timeout,
		retryCount,
		fetchFn: boundedFetch(maxRetryAfterS),
		// viem applies one cap to every method, to the body boundedFetch has already held to that method's cap.
		maxResponseBodySize: MAX_LOGS_BODY_BYTES,
		...(redirect && { fetchOptions: { redirect } }),
	})
	return rateLimitTolerant(transport, rateLimitBudgetMs, paceOf(url))
}
