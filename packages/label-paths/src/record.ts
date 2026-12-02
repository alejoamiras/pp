import { BN254_P } from "@pp/bridge-spec"
import { assertRecordRoot, type RootRecord, SnapshotError } from "./snapshot"

export type Hex = `0x${string}`

/** The registry's `current` slot: `WithHash<RootRecord, 6>` keeps the six fields here, in order, then their hash. A test pins it to the artifact. */
export const ROOT_RECORD_SLOT = 4n

/** The registry's `birth_intake` slot: zero there pauses shields, payment requests and payments. A test pins it to the artifact. */
export const BIRTH_INTAKE_SLOT = 11n

/** The registry's `SIZES_SLOT`, outside its declared storage: the pool list's length here, the birth list's one slot up. A test pins it to the source. */
export const SIZES_SLOT = 0x6c6973745f73697a6573n

export class RegistryAddressError extends Error {
	constructor(value: unknown) {
		super(`registry must be an AztecAddress string (0x and 64 lower-case hex digits, below p): ${String(value)}`)
		this.name = "RegistryAddressError"
	}
}

const ADDRESS = /^0x[0-9a-f]{64}$/
const HASH = /^0x[0-9a-fA-F]{64}$/
const DECIMAL = /^(0|[1-9][0-9]*)$/
const FIELD = /^0x[0-9a-fA-F]{1,64}$/
const U64_LIMIT = 2n ** 64n
const U32_LIMIT = 2n ** 32n

type Reply<T> = { result?: T; error?: { message: string } }

const RPC_TIMEOUT_MS = 10_000
/** The wait before each further attempt after a transport failure. */
const RETRY_BACKOFF_MS = [250, 1_000]

/** Runtime error codes for a connect, header or body timeout of the runtime's own: a timeout, never retried. */
const TIMEOUT_CODES = new Set([
	"ETIMEDOUT",
	"ConnectionTimedOut",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
])

type Answer = { status: number; text?: string }
type Sent = Answer | { failed: "timeout" | "transport"; code?: string }

/**
 * A controller that aborts with `parent` until `release()`. It stands in for `AbortSignal.any`, which browsers
 * the web app serves can lack (Safari before 17.4), and leaves no listener on a long-lived `parent`.
 */
function linked(parent: AbortSignal | undefined): { ctl: AbortController; release(): void } {
	const ctl = new AbortController()
	if (!parent) return { ctl, release: () => {} }
	const forward = () => ctl.abort(parent.reason)
	if (parent.aborted) forward()
	else parent.addEventListener("abort", forward, { once: true })
	return { ctl, release: () => parent.removeEventListener("abort", forward) }
}

const fieldOf = (e: unknown, key: "name" | "code"): unknown[] => {
	const o = e as { name?: unknown; code?: unknown; cause?: { name?: unknown; code?: unknown } } | null
	return [o?.[key], o?.cause?.[key]]
}

/** A runtime's code for a failure, when it is a bare identifier; never its message, which can quote the URL. */
const codeOf = (e: unknown) => fieldOf(e, "code").find((c): c is string => typeof c === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(c))

const isTimeout = (e: unknown) =>
	fieldOf(e, "name").includes("TimeoutError") || fieldOf(e, "code").some((c) => typeof c === "string" && TIMEOUT_CODES.has(c))

/**
 * One POST within {@link RPC_TIMEOUT_MS}, body read included. A status other than 2xx returns as soon as its
 * headers arrive, its body cancelled unread. `fresh` asks for a connection of its own.
 */
async function post(url: string, body: string, signal: AbortSignal | undefined, fresh: boolean): Promise<Sent> {
	const { ctl, release } = linked(signal)
	let timedOut = false
	const timer = setTimeout(() => {
		timedOut = true
		ctl.abort()
	}, RPC_TIMEOUT_MS)
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
			signal: ctl.signal,
			...(fresh ? { keepalive: false } : {}),
		})
		if (!res.ok) {
			res.body?.cancel().catch(() => {})
			return { status: res.status }
		}
		return { status: res.status, text: await res.text() }
	} catch (e) {
		return { failed: timedOut || isTimeout(e) ? "timeout" : "transport", code: codeOf(e) }
	} finally {
		clearTimeout(timer)
		release()
	}
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason)
		const stop = () => {
			clearTimeout(timer)
			reject(signal?.reason)
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop)
			resolve()
		}, ms)
		signal?.addEventListener("abort", stop, { once: true })
	})
}

/**
 * `text` with `url`, and each part of its path, query and user info of 8 characters or more, replaced by
 * `<node>`: a node, or a gateway before it, can echo the request's URL, and a URL can carry a key.
 */
function redact(text: string, url: string): string {
	const parts = [url]
	try {
		const u = new URL(url)
		parts.push(u.href, u.username, u.password, ...u.pathname.split("/"), ...u.search.slice(1).split(/[&=]/))
	} catch {}
	return parts
		.filter((p) => p.length >= 8)
		.sort((a, b) => b.length - a.length)
		.reduce((t, p) => t.split(p).join("<node>"), text)
}

function replyOf<T>(url: string, method: string, a: Answer): T {
	if (a.text === undefined) throw new Error(`${method}: HTTP ${a.status}`)
	let reply: Reply<T> | null
	try {
		reply = JSON.parse(a.text) as Reply<T> | null
	} catch {
		throw new Error(`${method}: the answer is not JSON`)
	}
	if (reply?.error) throw new Error(`${method}: ${redact(String(reply.error.message), url)}`)
	return reply?.result as T
}

/**
 * One JSON-RPC call. A transport failure, `fetch` or a 2xx body read rejecting, is tried twice more with the
 * same body, after 250 ms and then 1 s: a pooled keep-alive connection the far side closed as the request went
 * out fails that way, and no runtime resends a POST by itself. A further attempt asks for a fresh connection,
 * since after a long idle every pooled one can be closed; Bun honours `keepalive: false` so, and a browser,
 * which pools on its own terms, ignores it. A timeout (this call's own or the runtime's), an abort, an HTTP
 * status or a JSON-RPC error is never retried, and `signal` ends a wait at once. The worst added wait is
 * 1.25 s plus two more attempts of up to {@link RPC_TIMEOUT_MS} each. Errors name the method and the attempts,
 * and never quote the runtime's message or `url`.
 */
async function rpc<T>(url: string, method: string, params: unknown[], signal?: AbortSignal): Promise<T> {
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
	for (let attempt = 1; ; attempt++) {
		if (signal?.aborted) throw signal.reason
		const sent = await post(url, body, signal, attempt > 1)
		if (signal?.aborted) throw signal.reason
		if (!("failed" in sent)) return replyOf<T>(url, method, sent)
		const backoff = sent.failed === "timeout" ? undefined : RETRY_BACKOFF_MS[attempt - 1]
		if (backoff === undefined) throw failure(method, sent, attempt)
		await pause(backoff, signal)
	}
}

function failure(method: string, sent: Extract<Sent, { failed: unknown }>, attempt: number): Error {
	const why =
		sent.failed === "timeout"
			? `no answer within ${RPC_TIMEOUT_MS / 1_000} s`
			: `failed in transport${sent.code ? `, ${sent.code}` : ""}`
	return new Error(`${method}: ${why} (${attempt} ${attempt === 1 ? "attempt" : "attempts"})`)
}

type Anchor = { number: number; hash: Hex }
type BlockData = { blockHash?: unknown; header?: { globalVariables?: { blockNumber?: unknown } } }

function blockParam(at: number | Hex | undefined): unknown {
	if (typeof at === "number") {
		if (!Number.isSafeInteger(at) || at < 0) throw new RangeError(`at: not a block number: ${at}`)
		return at
	}
	if (at === undefined) return "latest"
	if (!HASH.test(at)) throw new RangeError(`at: not a block hash: ${at}`)
	return { hash: at }
}

/** A block-data answer's height and hash; undefined when either is missing or malformed. */
function anchorOf(data: BlockData | null): Anchor | undefined {
	const hash = data?.blockHash
	const n = data?.header?.globalVariables?.blockNumber
	const number = typeof n === "number" ? n : typeof n === "string" && DECIMAL.test(n) ? Number(n) : Number.NaN
	if (typeof hash !== "string" || !HASH.test(hash) || !Number.isSafeInteger(number) || number < 0) return undefined
	return { number, hash: hash as Hex }
}

/** The block `at` names (default the latest) by height and hash, refused when the node answers for another block. */
async function blockAnchor(url: string, at: number | Hex | undefined, signal?: AbortSignal): Promise<Anchor> {
	const anchor = anchorOf(await rpc<BlockData | null>(url, "node_getBlockData", [blockParam(at)], signal))
	if (!anchor) throw new Error(`node_getBlockData: no block for ${String(at ?? "latest")}`)
	// A bare-hash lookup resolves hash, then height, then block in separate reads, so a reorg between them answers for another block.
	if (typeof at === "string" && anchor.hash.toLowerCase() !== at.toLowerCase())
		throw new Error(`node_getBlockData: answered ${anchor.hash} for ${at}`)
	if (typeof at === "number" && anchor.number !== at) throw new Error(`node_getBlockData: answered block ${anchor.number} for ${at}`)
	return anchor
}

function decode(v: unknown, field: string, limit: bigint): bigint {
	if (typeof v !== "string" || !FIELD.test(v)) throw new Error(`node_getPublicStorageAt: ${field} out of range: not a hex field`)
	if (BigInt(v) >= limit) throw new Error(`node_getPublicStorageAt: ${field} out of range: ${v}`)
	return BigInt(v)
}

/**
 * Throws unless `r` is a record the registry can hold. A zero pool root is `set_poster`'s reset (or no
 * post yet), which clears every field but `sequence`. Any other record has a pool length, a birth length
 * that is 0 exactly when the birth root is, and `root = combineRoots(poolRoot, birthRoot)`. A violation
 * throws `SnapshotError("RootMismatch")` naming the field, except a pool root without a pool length,
 * which throws an `Error`: the registry predates list lengths.
 */
export function checkRootRecord(r: RootRecord): void {
	if (r.poolRoot === 0n) {
		for (const k of ["root", "birthRoot", "l1Block", "rootTime", "poolSize", "birthSize"] as const)
			if (r[k] !== 0n) throw new SnapshotError("RootMismatch", k)
		return
	}
	if (r.poolSize === 0n) throw new Error("readRootRecord: a pool root without a pool length: the registry predates list lengths")
	if ((r.birthRoot === 0n) !== (r.birthSize === 0n)) throw new SnapshotError("RootMismatch", "birthSize")
	assertRecordRoot(r)
}

/**
 * The registry's record and list lengths, keyless, by plain JSON-RPC to an Aztec node. `at` (a block
 * number or hash; default the latest block) is resolved to one block's height and hash first, and all
 * eight slots are read at both, so the lengths are the ones posted with the roots. Aztec 6.0.0's node
 * checks `{ number, hash }` against its block at that height, then reads by height alone, so the height is
 * resolved again after the reads: a block that replaced the anchor during the call throws; one replaced and
 * restored within the call (A, then B, then A) is not caught. A bare hash the node does not check. Throws
 * `RegistryAddressError` before any request for a malformed `registry`, an `Error` naming the JSON-RPC
 * method on a node error, an out-of-range value or a block other than the one asked for, and what
 * `checkRootRecord` throws for a record the registry cannot hold. Each request tries a transport failure
 * twice more with the same parameters, after 250 ms and then 1 s, so it adds at most 1.25 s plus two attempts
 * of up to 10 s each; a timeout, an HTTP status or a node error is not retried, and the first slot read to fail
 * ends the others. `signal` aborts the read, a wait between attempts included, with its reason. No error quotes
 * `aztecNode`.
 */
export async function readRootRecord(a: {
	aztecNode: string
	registry: Hex
	at?: number | Hex
	signal?: AbortSignal
}): Promise<RootRecord> {
	if (typeof a.registry !== "string" || !ADDRESS.test(a.registry) || BigInt(a.registry) >= BN254_P)
		throw new RegistryAddressError(a.registry)
	const anchor = await blockAnchor(a.aztecNode, a.at, a.signal)
	const slots = [0n, 1n, 2n, 3n, 4n, 5n].map((i) => ROOT_RECORD_SLOT + i).concat([SIZES_SLOT, SIZES_SLOT + 1n])
	// The first slot to fail ends the others, so none keeps retrying after the read has failed.
	const batch = linked(a.signal)
	const read = (s: bigint) =>
		rpc<unknown>(
			a.aztecNode,
			"node_getPublicStorageAt",
			[anchor, a.registry, `0x${s.toString(16).padStart(64, "0")}`],
			batch.ctl.signal,
		)
	let raw: unknown[]
	try {
		raw = await Promise.all(
			slots.map((s) =>
				read(s).catch((e: unknown) => {
					batch.ctl.abort(e)
					throw e
				}),
			),
		)
	} finally {
		batch.release()
	}
	// The node checks the hash, then reads by height, so a block that replaced the anchor between the two is read unseen.
	const after = await blockAnchor(a.aztecNode, anchor.number, a.signal)
	if (after.hash.toLowerCase() !== anchor.hash.toLowerCase())
		throw new Error(`node_getBlockData: block ${anchor.number} became ${after.hash} while ${anchor.hash} was read`)
	const record = {
		sequence: decode(raw[0], "sequence", U64_LIMIT),
		poolRoot: decode(raw[1], "poolRoot", BN254_P),
		birthRoot: decode(raw[2], "birthRoot", BN254_P),
		l1Block: decode(raw[3], "l1Block", U64_LIMIT),
		rootTime: decode(raw[4], "rootTime", U64_LIMIT),
		root: decode(raw[5], "root", BN254_P),
		poolSize: decode(raw[6], "poolSize", U32_LIMIT),
		birthSize: decode(raw[7], "birthSize", U32_LIMIT),
	}
	checkRootRecord(record)
	return record
}
