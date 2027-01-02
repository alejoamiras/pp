import { BN254_P } from "@pp/bridge-spec"
import { assertRecordRoot, type RootRecord, SnapshotError } from "./snapshot"

export type Hex = `0x${string}`

/** The registry's `current` slot: `WithHash<RootRecord, RECORD_FIELDS>` keeps the six fields here, in order, then their hash. A test pins it to the artifact. */
export const ROOT_RECORD_SLOT = 4n

/** The registry's `SIZES_SLOT`, outside its declared storage: the pool list's length. A test pins it to the source. */
export const SIZES_SLOT = 0x6c6973745f73697a6573n

/**
 * The class of the committed `AspRootRegistry`, the one whose storage {@link RECORD_LAYOUT} describes. An earlier class
 * laid its record out otherwise, so {@link readRootRecord} refuses any other before it reads a slot. bridge-core's
 * class-id test pins it to the artifact.
 */
export const REGISTRY_CLASS_ID: Hex = "0x0ab2ff081dfedda4d84bea73c436180db96f15e69546babfb1b07aaf40d83a71"

/** One field of the record {@link readRootRecord} returns: the Noir field it mirrors, that field's type and its storage slot. */
export type RecordSlot = Readonly<{ field: keyof RootRecord; noir: string; type: "u32" | "u64" | "Field"; slot: bigint }>

const laidOut = (base: bigint, fields: Omit<RecordSlot, "slot">[]): RecordSlot[] =>
	fields.map((f, i) => Object.freeze({ ...f, slot: base + BigInt(i) }))

/**
 * Where {@link readRootRecord} reads each field, the one table behind both its reads and its decode: `RootRecord`'s
 * fields in declared order from {@link ROOT_RECORD_SLOT}, one slot each, then `ListSizes`' from {@link SIZES_SLOT}.
 * Frozen, since the reader uses it as exported. A test pins the order, the names and the types to the artifact's
 * `get_current` and `get_sizes`, and the storage order to their derived `Packable`.
 */
export const RECORD_LAYOUT: readonly RecordSlot[] = Object.freeze([
	...laidOut(ROOT_RECORD_SLOT, [
		{ field: "sequence", noir: "sequence", type: "u64" },
		{ field: "poolRoot", noir: "pool_root", type: "Field" },
		{ field: "l1Block", noir: "l1_block", type: "u64" },
		{ field: "rootTime", noir: "root_time", type: "u64" },
		{ field: "root", noir: "root", type: "Field" },
		{ field: "priorRoot", noir: "prior_root", type: "Field" },
	]),
	...laidOut(SIZES_SLOT, [{ field: "poolSize", noir: "pool", type: "u32" }]),
])

export class RegistryAddressError extends Error {
	constructor(value: unknown) {
		super(`registry must be an AztecAddress string (0x and 64 lower-case hex digits, below p): ${String(value)}`)
		this.name = "RegistryAddressError"
	}
}

/** The registry address holds no contract, or one of a class other than {@link REGISTRY_CLASS_ID}. */
export class RegistryClassError extends Error {
	constructor(readonly found: string | null) {
		super(
			found === null
				? "readRootRecord: no contract at the registry address"
				: `readRootRecord: the registry is of class ${found}, not ${REGISTRY_CLASS_ID}`,
		)
		this.name = "RegistryClassError"
	}
}

const ADDRESS = /^0x[0-9a-f]{64}$/
const HASH = /^0x[0-9a-fA-F]{64}$/
const DECIMAL = /^(0|[1-9][0-9]*)$/
const FIELD = /^0x[0-9a-fA-F]{1,64}$/
/** The exclusive bound of a storage word of each Noir type. */
const LIMIT: Record<RecordSlot["type"], bigint> = { u32: 2n ** 32n, u64: 2n ** 64n, Field: BN254_P }

type Reply<T> = { result?: T; error?: { code?: unknown } }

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

/** Runtime error names and codes for an abort: never retried. */
const ABORTS = new Set(["AbortError", "ABORT_ERR", "UND_ERR_ABORTED"])

type Answer = { status: number; text?: string }
/** Why an attempt has no answer; only `transport` is retried. */
type Failure = { failed: "deadline" | "timeout" | "aborted" | "transport"; code?: string }

const WHY: Record<Failure["failed"], string> = {
	deadline: `no answer within ${RPC_TIMEOUT_MS / 1_000} s`,
	timeout: "the runtime timed out",
	aborted: "aborted",
	transport: "failed in transport",
}

/**
 * A controller of the caller's own, and a signal that aborts with it or with `parent`: `AbortSignal.any` where the
 * runtime has it. Elsewhere (Safari before 17.4) it is a listener on `parent`, removed by `release()`, which an
 * earlier listener that stops the event's propagation keeps from firing.
 */
function linked(parent: AbortSignal | undefined): { ctl: AbortController; signal: AbortSignal; release(): void } {
	const ctl = new AbortController()
	if (!parent) return { ctl, signal: ctl.signal, release: () => {} }
	if (typeof AbortSignal.any === "function") return { ctl, signal: AbortSignal.any([parent, ctl.signal]), release: () => {} }
	const forward = () => ctl.abort(parent.reason)
	if (parent.aborted) forward()
	else parent.addEventListener("abort", forward, { once: true })
	return { ctl, signal: ctl.signal, release: () => parent.removeEventListener("abort", forward) }
}

/** `key` on a rejection and on its cause; a getter that throws reads as nothing. */
function fieldsOf(e: unknown, key: "name" | "code"): unknown[] {
	const read = (o: unknown, k: string): unknown => {
		try {
			return (o as Record<string, unknown> | null | undefined)?.[k]
		} catch {
			return undefined
		}
	}
	return [read(e, key), read(read(e, "cause"), key)]
}

const among = (values: unknown[], set: Set<string>) => values.some((v) => typeof v === "string" && set.has(v))

/** What a rejection was, by its name and code only: a runtime's message can quote the URL. */
function failureOf(e: unknown): Failure {
	const [names, codes] = [fieldsOf(e, "name"), fieldsOf(e, "code")]
	const code = codes.find((c): c is string => typeof c === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(c))
	const failed =
		names.includes("TimeoutError") || among(codes, TIMEOUT_CODES)
			? "timeout"
			: among([...names, ...codes], ABORTS)
				? "aborted"
				: "transport"
	return { failed, ...(code ? { code } : {}) }
}

/**
 * One POST within {@link RPC_TIMEOUT_MS}, body read included. A status other than 2xx returns as soon as its
 * headers arrive, its body cancelled unread. `fresh` asks for a connection of its own.
 */
async function post(url: string, body: string, signal: AbortSignal | undefined, fresh: boolean): Promise<Answer | Failure> {
	const { ctl, signal: either, release } = linked(signal)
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
			signal: either,
			...(fresh ? { keepalive: false } : {}),
		})
		if (!res.ok) {
			res.body?.cancel().catch(() => {})
			return { status: res.status }
		}
		return { status: res.status, text: await res.text() }
	} catch (e) {
		// The caller's abort is `rpc`'s to throw with its reason, so the rejection is not even read.
		if (signal?.aborted) return { failed: "aborted" }
		return timedOut ? { failed: "deadline" } : failureOf(e)
	} finally {
		clearTimeout(timer)
		release()
	}
}

/** Waits `ms`, or rejects with `parent`'s reason as soon as it aborts. */
function pause(ms: number, parent: AbortSignal | undefined): Promise<void> {
	const { signal, release } = linked(parent)
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason)
		const stop = () => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", stop)
			resolve()
		}, ms)
		signal.addEventListener("abort", stop, { once: true })
	}).finally(release)
}

/**
 * The reply's result, or why there is none in fixed words: the status, or a JSON-RPC error's code, never a
 * server's text, since a node or a gateway before it can echo the request's URL, and a URL can carry a key.
 */
function resultOf<T>(a: Answer): { result: T } | { why: string } {
	if (a.text === undefined) return { why: `HTTP ${a.status}` }
	let reply: Reply<T> | null
	try {
		reply = JSON.parse(a.text) as Reply<T> | null
	} catch {
		return { why: "the answer is not JSON" }
	}
	if (!reply?.error) return { result: reply?.result as T }
	const code = reply.error.code
	return { why: typeof code === "number" && Number.isSafeInteger(code) ? `node error ${code}` : "node error" }
}

/**
 * One JSON-RPC call. A transport failure, `fetch` or a 2xx body read rejecting, is tried twice more with the
 * same body, after 250 ms and then 1 s: a pooled keep-alive connection the far side closed as the request went
 * out fails that way, and no runtime resends a POST by itself. A further attempt asks for a fresh connection,
 * since after a long idle every pooled one can be closed; Bun honours `keepalive: false` so, and a browser,
 * which pools on its own terms, ignores it. A timeout (this call's own or the runtime's), an abort, an HTTP
 * status or a JSON-RPC error is never retried, and `signal` ends a wait at once, throwing its reason. The worst
 * added wait is 1.25 s plus two more attempts of up to {@link RPC_TIMEOUT_MS} each. Errors name the method, why
 * in fixed words with a status or code, and the attempts made; never a server's or a runtime's text.
 */
async function rpc<T>(url: string, method: string, params: unknown[], signal?: AbortSignal): Promise<T> {
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
	for (let attempt = 1; ; attempt++) {
		if (signal?.aborted) throw signal.reason
		const sent = await post(url, body, signal, attempt > 1)
		if (signal?.aborted) throw signal.reason
		const backoff = "failed" in sent && sent.failed === "transport" ? RETRY_BACKOFF_MS[attempt - 1] : undefined
		if (backoff === undefined) return settle<T>(method, sent, attempt)
		await pause(backoff, signal)
	}
}

/** The answer's result, or the error that ends the call after `attempt` attempts. */
function settle<T>(method: string, sent: Answer | Failure, attempt: number): T {
	const out = "failed" in sent ? { why: `${WHY[sent.failed]}${sent.code ? `, ${sent.code}` : ""}` } : resultOf<T>(sent)
	if ("result" in out) return out.result
	throw new Error(`${method}: ${out.why} (${attempt} ${attempt === 1 ? "attempt" : "attempts"})`)
}

type Anchor = { number: number; hash: Hex }
type Instance = { currentContractClassId?: unknown }

/** Throws `RegistryClassError` unless `registry` holds a contract of {@link REGISTRY_CLASS_ID} at `anchor`. */
async function assertRegistryClass(url: string, registry: Hex, anchor: Anchor, signal?: AbortSignal): Promise<void> {
	const instance = await rpc<Instance | null>(url, "node_getContract", [registry, anchor], signal)
	if (instance === null || instance === undefined) throw new RegistryClassError(null)
	const found = instance.currentContractClassId
	if (typeof found !== "string" || !HASH.test(found)) throw new Error("node_getContract: no class id in the answer")
	if (found.toLowerCase() !== REGISTRY_CLASS_ID) throw new RegistryClassError(found.toLowerCase())
}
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
 * Throws `SnapshotError("RootMismatch")`, naming the field, unless `r` is a record the registry can hold. A zero
 * pool root is `set_poster`'s reset (or no post yet), which clears every field but `sequence`, the prior root
 * included. Any other record has a pool length and `root = registryRoot(poolRoot)`.
 */
export function checkRootRecord(r: RootRecord): void {
	if (r.poolRoot === 0n) {
		for (const k of ["root", "priorRoot", "l1Block", "rootTime", "poolSize"] as const)
			if (r[k] !== 0n) throw new SnapshotError("RootMismatch", k)
		return
	}
	if (r.poolSize === 0n) throw new SnapshotError("RootMismatch", "poolSize")
	assertRecordRoot(r)
}

/**
 * The registry's record and pool length, keyless, by plain JSON-RPC to an Aztec node. `at` (a block number or hash;
 * default the latest block) is resolved to one block's height and hash, the registry's class is checked there before
 * any slot is read, so none is read from a registry whose storage {@link RECORD_LAYOUT} does not describe, and all
 * seven slots are read at both, so the length is the one posted with the root. Aztec 6.0.0's node
 * checks `{ number, hash }` against its block at that height, then reads by height alone, so the height is
 * resolved again after the reads: a block that replaced the anchor during the call throws; one replaced and
 * restored within the call (A, then B, then A) is not caught. A bare hash the node does not check. Throws
 * `RegistryAddressError` before any request for a malformed `registry`, `RegistryClassError` before any slot is read
 * for an address that holds no contract or another class, an `Error` naming the JSON-RPC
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
	await assertRegistryClass(a.aztecNode, a.registry, anchor, a.signal)
	const slots = RECORD_LAYOUT.map((e) => e.slot)
	// The first slot to fail ends the others, so none keeps retrying after the read has failed.
	const batch = linked(a.signal)
	const read = (s: bigint) =>
		rpc<unknown>(a.aztecNode, "node_getPublicStorageAt", [anchor, a.registry, `0x${s.toString(16).padStart(64, "0")}`], batch.signal)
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
	const record = Object.fromEntries(RECORD_LAYOUT.map((e, i) => [e.field, decode(raw[i], e.field, LIMIT[e.type])])) as RootRecord
	checkRootRecord(record)
	return record
}
