/**
 * The send rules every keyed L1 send follows, whether forge's (through the loopback relay) or a viem
 * wallet's: `eth_sendRawTransaction` goes to the send endpoint, every other call to the read endpoint.
 *
 * Before a send leaves, its envelope is decoded: it must be of type 0, 1 or 2, for the expected chain id,
 * signed by one of the expected addresses, and no other transaction of that sender's at that nonce may
 * have gone out through this path, but a repricing the caller released: the same call (to, data and value)
 * at strictly higher fees. Only the bytes received are forwarded, and their hash is computed
 * here. Success is an allow-list: the endpoint answered the local hash, or exactly "already known" or
 * "transaction already imported" (a hash commits to the exact signed bytes), or a lookup found the hash.
 * Each answer is classified:
 *
 * - the local hash: admitted. Another hash: refused at once.
 * - exactly "already known" or "transaction already imported", in any case: admitted.
 * - "nonce too low" or "replacement (transaction) underpriced": admitted if either endpoint knows the
 *   local hash; else a conflict, reported with the hash and nonce.
 * - refused (HTTP 429, a JSON-RPC limit alloy retries, a connection refused before the write) and
 *   ambiguous (a timeout, a reset, any other HTTP 5xx, the other errors alloy retries, an unreadable
 *   body): the same bytes go again, inside one budget shorter than forge's 45 s request timeout, the
 *   last attempt just before it ends. Then either endpoint knowing the hash makes it admitted; else it
 *   fails, with the hash and nonce and whether any attempt got an answer other than a refusal. One with
 *   none never left, and frees its nonce.
 * - anything else, however worded: admitted if either endpoint knows the local hash; else final, passed
 *   through as the endpoint gave it, and the same bytes sent again get that answer without leaving,
 *   but through `resend`.
 * - a message that is not a string is read as no words at all: only its code counts.
 *
 * The same bytes sent while a send of them is under way join it.
 *
 * An endpoint knows a transaction when it answers `eth_getTransactionByHash` with HTTP 200 and that hash.
 * After an admission the read endpoint must show the hash within `visibilityMs`; each time it does not,
 * the same bytes go to the send endpoint again, until an answer other than an admission or a refusal.
 * Every attempt goes to `journal` with its hash and nonce before its bytes can leave, and its answer
 * after, so the log holds every send that could have reached an endpoint; an attempt the journal does
 * not take is never sent. A journal that refuses an entry ends the send (`journal`): one an endpoint took
 * already counts as sent, and one no attempt of which may have left frees its nonce. Both endpoints are
 * fetched with redirects refused.
 */
import { type Address, type Hex, isAddressEqual, keccak256, parseTransaction, recoverTransactionAddress } from "viem"

const KNOWN = /^\s*(?:already known|transaction already imported)\s*$/i
/**
 * The words, matched whole and in any case, that make an answer a conflict: the send lost its nonce to
 * another transaction. A client that reads a conflict's `data` must take every one of them.
 */
export const CONFLICT_WORDS = ["nonce too low", "replacement transaction underpriced", "replacement underpriced"] as const
const CONFLICT = new RegExp(CONFLICT_WORDS.map((w) => `\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).join("|"), "i")
/**
 * The answers alloy-json-rpc 2.0.1 retries, split by what they say. A limit (rate, credits, concurrent
 * requests) is a gateway's refusal before it handles the request, so the bytes never left. "upstream
 * error" (-32055), "too busy" (1008) and "header not found" may come after a gateway forwarded them, so
 * they are re-sent alike but count as unanswered; one whose words name a limit stays a refusal.
 */
const LIMITED_CODES = new Set([429, -32005])
const BUSY_CODES = new Set([1008, -32055])
const LIMITED_WITH: ReadonlyMap<number, string> = new Map([
	[-32016, "rate limit"],
	[-32012, "credits"],
	[-32007, "request limit reached"],
])
const LIMITED_EXACT = new Set(["daily request count exceeded, request rate limited"])
const BUSY_EXACT = new Set(["header not found"])
const LIMITED_PARTS = [
	"rate limit",
	"rate exceeded",
	"too many requests",
	"credits limited",
	"request limit",
	"maximum number of concurrent requests",
]
/** Typed envelopes a send may carry: legacy, EIP-2930, EIP-1559. */
const TYPES: ReadonlySet<string> = new Set(["legacy", "eip2930", "eip1559"])
/** Upstream words go to the send log; a raw transaction an endpoint echoes back is cut to its length. */
const LONG_HEX = /0x[0-9a-fA-F]{80,}/g
const MAX_DETAIL = 300
/**
 * A gateway refuses with 429 before it forwards anything, but may answer 503 after it did, so a 503 is
 * ambiguous: a send that a down endpoint answers only 503 keeps its nonce, and its caller reprices it
 * rather than risk a second transaction at that nonce.
 */
const REFUSED_STATUS = new Set([429])
const JSON_HEADERS = { "content-type": "application/json" }

export type SendPathOptions = {
	readUrl: string
	sendUrl: string
	chainId: number
	/** The addresses a send may come from; any other recovered sender is refused before forwarding. */
	senders: readonly Address[]
	/** One send's whole budget for re-sends, before the final lookups; default 35 s. */
	budgetMs?: number
	/** One attempt's deadline, cut to what the budget has left; default 10 s. */
	attemptTimeoutMs?: number
	/** The first wait between attempts, doubled up to 4 s; default 500 ms. */
	delayMs?: number
	/** How long the read endpoint gets to show an admitted hash before the bytes go again; default 30 s. */
	visibilityMs?: number
	/** How often the read endpoint is asked for an admitted hash; default 2 s. */
	visibilityPollMs?: number
	/** Re-pushes after which an invisible send is left to the caller's own deadline; default 4. */
	rePushes?: number
	journal?: (entry: JournalEntry) => void
}

/** One line of the send log: public data only, never a key or a raw transaction. */
export type JournalEntry = {
	at: string
	hash: Hex
	nonce: number
	endpoint: "send" | "read"
	event: string
}

export type SentTx = { hash: Hex; nonce: number; sender: Address }

/** The claim key of `tx`'s sender and nonce. */
const keyOf = (tx: SentTx) => `${tx.sender.toLowerCase()}:${tx.nonce}`

/** What a repricing of a transaction must keep, and the fees it must exceed. */
type Terms = { to: string; data: string; value: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

/** `raw`'s call and fees; a legacy or EIP-2930 price counts as both fee fields. Only bytes {@link checkEnvelope} decoded come here. */
function termsOf(raw: Hex): Terms {
	const tx = parseTransaction(raw)
	const price = tx.gasPrice ?? 0n
	return {
		to: (tx.to ?? "").toLowerCase(),
		data: (tx.data ?? "0x").toLowerCase(),
		value: tx.value ?? 0n,
		maxFeePerGas: tx.maxFeePerGas ?? price,
		maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? price,
	}
}

export type SendPathErrorKind = "envelope" | "nonce" | "final" | "other-hash" | "conflict" | "budget" | "closed" | "journal"

/**
 * Why a send was not admitted. `upstream` holds a final answer as the endpoint gave it; `data` the
 * endpoint's words for a refusal, kept out of `message` so no client reads a rate limit into it and retries.
 * `mayBeOut`: whether any attempt of its bytes got an answer other than a refusal, so that it may still
 * land. A send that ran out of budget, was cut, or whose journal refused an entry (`budget`, `closed`,
 * `journal`, the journal's error as `cause`) without one frees its nonce again.
 */
export class SendPathError extends Error {
	readonly kind: SendPathErrorKind
	readonly tx?: SentTx
	readonly upstream?: { status: number; body: string }
	readonly data?: string
	readonly mayBeOut: boolean

	constructor(
		kind: SendPathErrorKind,
		message: string,
		tx?: SentTx,
		upstream?: { status: number; body: string },
		data?: string,
		mayBeOut = false,
		cause?: unknown,
	) {
		super(message, cause === undefined ? undefined : { cause })
		this.name = "SendPathError"
		this.kind = kind
		this.tx = tx
		this.upstream = upstream
		this.data = data
		this.mayBeOut = mayBeOut
	}
}

export type Outcome =
	| { kind: "admitted" }
	| { kind: "known" }
	| { kind: "other-hash"; got: string }
	| { kind: "conflict"; detail: string }
	| { kind: "refused"; detail: string }
	| { kind: "ambiguous"; detail: string }
	| { kind: "final"; status: number; body: string; detail: string }

type Answer = { result?: unknown; error?: { code?: unknown; message?: unknown } }

export function parseAnswer(text: string): Answer | undefined {
	try {
		const a: unknown = JSON.parse(text)
		return a !== null && typeof a === "object" && !Array.isArray(a) ? (a as Answer) : undefined
	} catch {
		return undefined
	}
}

/**
 * Whether alloy would repeat this error answer on its own: `ErrorPayload::is_retry_err` of
 * alloy-json-rpc 2.0.1, the version forge 1.7.1 carries, rule for rule and case-sensitive. Here such an
 * answer is re-sent inside the budget, so no client re-sends behind the path.
 */
export function isRefusal(error: NonNullable<Answer["error"]>): boolean {
	return isLimit(error) || BUSY_CODES.has(Number(error.code)) || BUSY_EXACT.has(textOf(error))
}

/** Of the answers {@link isRefusal} takes, those that say a limit refused the request before it was handled. */
function isLimit(error: NonNullable<Answer["error"]>): boolean {
	const code = Number(error.code)
	const message = textOf(error)
	if (LIMITED_CODES.has(code)) return true
	const part = LIMITED_WITH.get(code)
	if (part !== undefined && message.includes(part)) return true
	return LIMITED_EXACT.has(message) || LIMITED_PARTS.some((p) => message.includes(p))
}

/** An error's message, or "" when it is not a string: no rule reads words into another type. */
const textOf = (error: NonNullable<Answer["error"]>): string => (typeof error.message === "string" ? error.message : "")

function classifyError(status: number, text: string, error: NonNullable<Answer["error"]>): Outcome {
	const message = textOf(error)
	const detail = `${error.code} ${String(error.message ?? "")}`
	if (KNOWN.test(message)) return { kind: "known" }
	if (CONFLICT.test(message)) return { kind: "conflict", detail }
	if (isRefusal(error)) return isLimit(error) ? { kind: "refused", detail } : { kind: "ambiguous", detail }
	return { kind: "final", status, body: text, detail }
}

/** Classifies one endpoint answer to a send of the transaction whose hash is `hash`. */
export function classifySend(status: number, text: string, hash: Hex): Outcome {
	if (REFUSED_STATUS.has(status)) return { kind: "refused", detail: `HTTP ${status}` }
	if (status >= 500) return { kind: "ambiguous", detail: `HTTP ${status}` }
	if (status !== 200) return { kind: "final", status, body: text, detail: `HTTP ${status}` }
	const a = parseAnswer(text)
	if (a?.error !== undefined && a.error !== null) return classifyError(status, text, a.error)
	if (typeof a?.result === "string") return a.result.toLowerCase() === hash ? { kind: "admitted" } : { kind: "other-hash", got: a.result }
	return { kind: "ambiguous", detail: "an unreadable body" }
}

/** A fetch that threw: refused when the connection was refused before anything was written, else ambiguous. */
export function classifyThrown(e: unknown): Outcome {
	const code = (e as { code?: unknown })?.code
	if (code === "ConnectionRefused" || code === "ECONNREFUSED") return { kind: "refused", detail: "connection refused" }
	return { kind: "ambiguous", detail: e instanceof Error ? `${e.name}${code ? ` ${String(code)}` : ""}` : "a broken connection" }
}

/**
 * The transaction a raw send carries, if it may be sent: its chain id is `chainId` and its recovered
 * sender is one of `senders`.
 * @throws SendPathError (`envelope`) for undecodable bytes, a type other than 0, 1 or 2, another or no chain id, or another sender
 */
export async function checkEnvelope(raw: Hex, chainId: number, senders: readonly Address[]): Promise<SentTx> {
	let tx: ReturnType<typeof parseTransaction>
	let sender: Address
	try {
		tx = parseTransaction(raw)
		sender = await recoverTransactionAddress({
			serializedTransaction: raw as Parameters<typeof recoverTransactionAddress>[0]["serializedTransaction"],
		})
	} catch (e) {
		throw new SendPathError("envelope", `refused: the raw transaction does not decode (${(e as Error).message.split("\n")[0]})`)
	}
	const hash = keccak256(raw)
	if (!TYPES.has(String(tx.type)))
		throw new SendPathError("envelope", `refused: ${hash} is a ${tx.type} transaction; only types 0, 1 and 2 are sent`)
	const nonce = Number(tx.nonce ?? 0)
	if (tx.chainId !== chainId) throw new SendPathError("envelope", `refused: ${hash} is for chain ${tx.chainId ?? "none"}, not ${chainId}`)
	if (!senders.some((s) => isAddressEqual(s, sender)))
		throw new SendPathError("envelope", `refused: ${hash} is signed by ${sender}, which this command does not send from`)
	return { hash, nonce, sender }
}

export async function postJson(
	url: string,
	body: string,
	timeoutMs: number,
	stop?: AbortSignal,
): Promise<{ status: number; text: string }> {
	const timeout = AbortSignal.timeout(timeoutMs)
	const signal = stop ? AbortSignal.any([timeout, stop]) : timeout
	const res = await fetch(url, { method: "POST", headers: JSON_HEADERS, body, redirect: "error", signal })
	return { status: res.status, text: await res.text() }
}

/** A wait that `stop` cuts short. */
const pause = (ms: number, stop?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const t = setTimeout(done, Math.max(0, ms))
		function done() {
			clearTimeout(t)
			stop?.removeEventListener("abort", done)
			resolve()
		}
		stop?.addEventListener("abort", done, { once: true })
	})
/** The time `attempts` reads and the waits between its attempts; tests only, and `sleep` must resolve or honor `stop`. */
export type SendPathClock = { now: () => number; sleep: (ms: number, stop?: AbortSignal) => Promise<void> }
const REAL_CLOCK: SendPathClock = { now: () => Date.now(), sleep: pause }
const short = (event: string) => event.replace(LONG_HEX, (h) => `${h.slice(0, 10)}…(${(h.length - 2) / 2} bytes)`).slice(0, MAX_DETAIL)
/** Whether an `eth_getTransactionByHash` answer names `hash`: anything else is no proof. */
const names = (status: number, text: string, hash: Hex) => {
	const r = parseAnswer(text)?.result as { hash?: unknown } | null | undefined
	return status === 200 && typeof r?.hash === "string" && r.hash.toLowerCase() === hash
}
/** A block tag a nonce floor applies to: the latest or pending count, not a historical one. */
export const isHead = (tag: unknown) => tag === undefined || tag === "latest" || tag === "pending"
/** A wait that does not hold the process open, for the watches that outlive a command's last send. */
const idle = (ms: number) =>
	new Promise<void>((r) => {
		const t = setTimeout(r, ms) as { unref?: () => void }
		t.unref?.()
	})
const LOOKUP_TIMEOUT_MS = 3_000

type Resolved = Required<Omit<SendPathOptions, "journal">> & { journal: (entry: JournalEntry) => void }

function resolve(o: SendPathOptions): Resolved {
	return {
		readUrl: o.readUrl,
		sendUrl: o.sendUrl,
		chainId: o.chainId,
		senders: o.senders,
		budgetMs: o.budgetMs ?? 35_000,
		attemptTimeoutMs: o.attemptTimeoutMs ?? 10_000,
		delayMs: o.delayMs ?? 500,
		visibilityMs: o.visibilityMs ?? 30_000,
		visibilityPollMs: o.visibilityPollMs ?? 2_000,
		rePushes: o.rePushes ?? 4,
		journal: o.journal ?? (() => {}),
	}
}

/** A send path over two endpoints. `send` resolves to the local hash once a send is admitted. */
export class SendPath {
	readonly o: Resolved
	/** Every admitted transaction, by hash; the relay's nonce floor reads it. */
	readonly sent = new Map<Hex, SentTx>()
	/**
	 * The one hash each sender's nonce may go out as, from its first attempt on, until a repricing takes it
	 * or its send ends with no attempt that may have left.
	 */
	private readonly claimed = new Map<string, Hex>()
	/** Each claimed hash's call and fees, which a repricing of it is held to, its sender and nonce, and its bytes. */
	private readonly terms = new Map<Hex, Terms & { key: string; raw: Hex }>()
	/**
	 * Hashes an attempt of which got any answer but a refusal, or a lookup found: they may be out, since only
	 * a refusal says the bytes never left. Recorded before the journal takes the answer, which may throw.
	 */
	private readonly perhapsOut = new Set<Hex>()
	/** Per sender and nonce, the holder one repricing may take it from, as {@link SendPath.reprice} released it. */
	private readonly released = new Map<string, Hex>()
	/** Per sender and nonce, the repricing under way; it takes the nonce once admitted. */
	private readonly repricing = new Map<string, Hex>()
	/** Sends that got a final answer, which the same bytes get again without leaving. */
	private readonly finals = new Map<Hex, SendPathError>()
	/** The send under way for each hash; the same bytes sent meanwhile join it. */
	private readonly inflight = new Map<Hex, Promise<Hex>>()
	private readonly watches = new Map<Hex, Promise<number | undefined>>()
	private closed = false
	private readonly clock: SendPathClock

	constructor(opts: SendPathOptions, clock: SendPathClock = REAL_CLOCK) {
		this.o = resolve(opts)
		this.clock = clock
	}

	private note(tx: SentTx, endpoint: JournalEntry["endpoint"], event: string): void {
		try {
			this.o.journal({ at: new Date().toISOString(), hash: tx.hash, nonce: tx.nonce, endpoint, event: short(event) })
		} catch (cause) {
			const why = cause instanceof Error ? cause.message : String(cause)
			throw new SendPathError(
				"journal",
				`${tx.hash} (nonce ${tx.nonce}): the send log refused "${short(event)}": ${why}`,
				tx,
				undefined,
				undefined,
				this.mayBeOut(tx),
				cause,
			)
		}
	}

	private async attempt(raw: Hex, tx: SentTx, n: number, timeoutMs: number, stop?: AbortSignal): Promise<Outcome> {
		const body = JSON.stringify({ jsonrpc: "2.0", id: n, method: "eth_sendRawTransaction", params: [raw] })
		this.note(tx, "send", `attempt ${n}: sending`)
		let out: Outcome
		try {
			const { status, text } = await postJson(this.o.sendUrl, body, timeoutMs, stop)
			out = classifySend(status, text, tx.hash)
		} catch (e) {
			out = classifyThrown(e)
		}
		if (out.kind !== "refused") this.perhapsOut.add(tx.hash)
		if (out.kind === "admitted" || out.kind === "known") this.taken(tx)
		this.note(tx, "send", `attempt ${n}: ${out.kind}${"detail" in out ? ` (${out.detail})` : ""}`)
		return out
	}

	/** True when either endpoint knows `tx`, pending or mined, which then counts as sent. */
	private async known(tx: SentTx): Promise<boolean> {
		const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [tx.hash] })
		for (const [endpoint, url] of [
			["read", this.o.readUrl],
			["send", this.o.sendUrl],
		] as const) {
			let found: string
			try {
				const { status, text } = await postJson(url, body, LOOKUP_TIMEOUT_MS)
				found = names(status, text, tx.hash) ? "found" : "not found"
			} catch (e) {
				found = classifyThrown(e).kind
			}
			// Outside the fetch's catch: a journal that throws is not a lookup that failed.
			if (found === "found") this.taken(tx)
			this.note(tx, endpoint, `lookup: ${found}`)
			if (found === "found") return true
		}
		return false
	}

	/**
	 * Counts `tx` as sent once an endpoint took it: it holds its nonce and raises its sender's head count.
	 * Recorded before the journal takes that answer, which may throw.
	 */
	private taken(tx: SentTx): void {
		this.perhapsOut.add(tx.hash)
		this.endRepricing(tx, true)
		this.sent.set(tx.hash, tx)
	}

	private admitted(raw: Hex, tx: SentTx, stop?: AbortSignal): Hex {
		this.taken(tx)
		if (this.watches.has(tx.hash)) return tx.hash
		// A watch whose journal fails ends unseen rather than rejecting where nobody may await it.
		this.watches.set(
			tx.hash,
			this.watch(raw, tx, stop).catch(() => undefined),
		)
		return tx.hash
	}

	/** What one outcome ends in: the hash, an error, or undefined when the same bytes go again. */
	private async settle(raw: Hex, tx: SentTx, out: Outcome, stop?: AbortSignal): Promise<Hex | SendPathError | undefined> {
		switch (out.kind) {
			case "admitted":
			case "known":
				return this.admitted(raw, tx, stop)
			case "other-hash":
				return new SendPathError(
					"other-hash",
					`the send endpoint answered ${out.got} for ${tx.hash}`,
					tx,
					undefined,
					undefined,
					this.mayBeOut(tx),
				)
			case "final": {
				if (await this.known(tx)) return this.admitted(raw, tx, stop)
				const final = new SendPathError(
					"final",
					`${tx.hash} (nonce ${tx.nonce}) was refused: ${out.detail}`,
					tx,
					out,
					undefined,
					this.mayBeOut(tx),
				)
				this.finals.set(tx.hash, final)
				return final
			}
			case "conflict":
				if (await this.known(tx)) return this.admitted(raw, tx, stop)
				return new SendPathError(
					"conflict",
					`${tx.hash} lost nonce ${tx.nonce} to another transaction`,
					tx,
					undefined,
					out.detail,
					this.mayBeOut(tx),
				)
			default:
				return undefined
		}
	}

	/**
	 * Claims `tx`'s sender and nonce for its hash. Another hash at a held nonce leaves only as a released
	 * repricing of the holder, which takes the nonce once admitted; the same bytes sent again join it.
	 */
	private claim(tx: SentTx, raw: Hex): void {
		const key = keyOf(tx)
		const held = this.claimed.get(key)
		const terms = termsOf(raw)
		if (held !== undefined && held !== tx.hash && this.repricing.get(key) !== tx.hash) {
			const why = this.unlikeRepricing(key, held, terms)
			if (why) throw new SendPathError("nonce", `refused: ${tx.hash} would reuse nonce ${tx.nonce}; ${why}`, tx)
			this.released.delete(key)
			this.repricing.set(key, tx.hash)
			// Released again for it, as `resend` is a holder: a final answer it got before is a moment's.
			this.finals.delete(tx.hash)
		}
		if (held === undefined) this.claimed.set(key, tx.hash)
		this.terms.set(tx.hash, { ...terms, key, raw })
	}

	/** Why `next` may not take the nonce `held` holds, or undefined when it reprices `held`, which was released. */
	private unlikeRepricing(key: string, held: Hex, next: Terms): string | undefined {
		const was = this.terms.get(held)
		if (this.released.get(key) !== held || !was) return `this command already sent ${held} at that nonce and is waiting on it`
		if (next.to !== was.to || next.data !== was.data || next.value !== was.value) return `it does not make the call ${held} makes`
		if (next.maxFeePerGas <= was.maxFeePerGas || next.maxPriorityFeePerGas <= was.maxPriorityFeePerGas)
			return `it does not pay strictly more than ${held} in both fee fields`
		return undefined
	}

	/** Ends `tx`'s repricing: once admitted it holds the nonce; otherwise the holder stays and may be released again. */
	private endRepricing(tx: SentTx, admitted: boolean): void {
		const key = keyOf(tx)
		if (this.repricing.get(key) !== tx.hash) return
		this.repricing.delete(key)
		if (admitted) this.claimed.set(key, tx.hash)
	}

	/**
	 * Lets one later transaction take the sender and nonce `hash` holds on this path, if it makes the same
	 * call (to, data and value) at a strictly higher max fee and tip than `hash`. Any other transaction at
	 * that nonce stays refused, and a refused one leaves the release open.
	 * @throws SendPathError (`nonce`) when `hash` holds no nonce here (never sent, or since repriced), or a
	 *   repricing of it is still under way
	 */
	reprice(hash: Hex): void {
		const h = hash.toLowerCase() as Hex
		const t = this.terms.get(h)
		if (!t || this.claimed.get(t.key) !== h) throw new SendPathError("nonce", `refused: ${h} holds no nonce on this send path`)
		const under = this.repricing.get(t.key)
		if (under) throw new SendPathError("nonce", `refused: ${under}, a repricing of ${h}, is still under way`)
		this.released.set(t.key, h)
	}

	/**
	 * Sends again the bytes of `hash`, which holds its nonce here, under the rules of {@link send}, a final
	 * answer they got before included: a holder a caller cannot outbid is kept before the endpoints while it waits.
	 * @throws SendPathError (`nonce`) when `hash` holds no nonce here; otherwise as {@link send}
	 */
	async resend(hash: Hex, stop?: AbortSignal): Promise<Hex> {
		const h = hash.toLowerCase() as Hex
		const t = this.terms.get(h)
		if (!t || this.claimed.get(t.key) !== h) throw new SendPathError("nonce", `refused: ${h} holds no nonce on this send path`)
		// A final answer is a moment's: funds or a base fee may have changed since. Only `send` keeps answering it.
		this.finals.delete(h)
		return this.send(t.raw, stop)
	}

	/** The nonce `hash` was admitted at on this path, if it was. */
	nonceOf(hash: Hex): number | undefined {
		return this.sent.get(hash.toLowerCase() as Hex)?.nonce
	}

	/** One past the highest nonce `sender` was admitted at, if any. */
	nextNonce(sender: string): number | undefined {
		let next: number | undefined
		for (const t of this.sent.values()) if (isAddressEqual(t.sender, sender as Address)) next = Math.max(next ?? 0, t.nonce + 1)
		return next
	}

	/** A head transaction count for one of the senders, raised to {@link nextNonce} when the endpoint answers below it. */
	floorCount(params: unknown, count: unknown): unknown {
		const [who, tag] = Array.isArray(params) ? params : []
		const next = typeof who === "string" && isHead(tag) ? this.nextNonce(who) : undefined
		if (next === undefined || typeof count !== "string" || BigInt(count) >= BigInt(next)) return count
		return `0x${next.toString(16)}`
	}

	/**
	 * Sends `raw` under the rules above and resolves to its local hash once it is admitted. Once `stop`
	 * aborts, this send and the visibility watch it started forward nothing more, as if the path had
	 * closed for them alone; bytes already under way keep the signal of the send that started them.
	 * @throws SendPathError naming the hash and nonce of a send that was not admitted
	 */
	async send(raw: Hex, stop?: AbortSignal): Promise<Hex> {
		const tx = await checkEnvelope(raw, this.o.chainId, this.o.senders)
		this.claim(tx, raw)
		const under = this.inflight.get(tx.hash)
		if (under) return under
		const run = this.attempts(raw, tx, stop)
			.catch((e: unknown) => {
				this.endRepricing(tx, false)
				if (e instanceof SendPathError && (e.kind === "budget" || e.kind === "closed" || e.kind === "journal") && !e.mayBeOut)
					this.unclaim(tx)
				throw e
			})
			.finally(() => this.inflight.delete(tx.hash))
		this.inflight.set(tx.hash, run)
		return run
	}

	/** Frees the nonce `tx` holds, whose bytes never left: no attempt of them went unanswered or was admitted. */
	private unclaim(tx: SentTx): void {
		const key = keyOf(tx)
		if (this.claimed.get(key) !== tx.hash) return
		this.claimed.delete(key)
		this.released.delete(key)
		this.terms.delete(tx.hash)
	}

	/** Whether `tx`'s bytes may be out: an attempt of them got an answer other than a refusal, or a lookup found them. */
	private mayBeOut(tx: SentTx): boolean {
		return this.perhapsOut.has(tx.hash) || this.sent.has(tx.hash)
	}

	/** Why no further attempt of `tx` may leave: a final answer it got, the path closed, or its sender stopped. */
	private ended(tx: SentTx, stop?: AbortSignal): SendPathError | undefined {
		const final = this.finals.get(tx.hash)
		if (final) return final
		const why = this.closed ? "the send path closed" : stop?.aborted ? "its sender stopped" : undefined
		if (why === undefined) return undefined
		return new SendPathError(
			"closed",
			`${tx.hash} (nonce ${tx.nonce}) was not admitted: ${why}`,
			tx,
			undefined,
			undefined,
			this.mayBeOut(tx),
		)
	}

	private async attempts(raw: Hex, tx: SentTx, stop?: AbortSignal): Promise<Hex> {
		const deadline = this.clock.now() + this.o.budgetMs
		// What the last attempt gets of the budget at least; a shorter one could not be answered.
		const reserve = Math.min(1_000, this.o.budgetMs / 10)
		let first: string | undefined
		for (let n = 1; ; n++) {
			const ended = this.ended(tx, stop)
			if (ended) throw ended
			const out = await this.attempt(raw, tx, n, Math.min(this.o.attemptTimeoutMs, Math.max(1, deadline - this.clock.now())), stop)
			const end = await this.settle(raw, tx, out, stop)
			if (typeof end === "string") return end
			if (end) throw end
			first ??= "detail" in out ? out.detail : out.kind
			const wait = Math.min(this.o.delayMs * 2 ** (n - 1), 4_000, deadline - this.clock.now() - reserve)
			if (wait < 0) break
			await this.clock.sleep(wait, stop)
		}
		const ended = this.ended(tx, stop)
		if (ended) throw ended
		if (await this.known(tx)) return this.admitted(raw, tx, stop)
		throw new SendPathError(
			"budget",
			`${tx.hash} (nonce ${tx.nonce}) was not admitted within ${this.o.budgetMs} ms`,
			tx,
			undefined,
			first,
			this.mayBeOut(tx),
		)
	}

	private async visibleOnRead(tx: SentTx): Promise<boolean> {
		const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [tx.hash] })
		try {
			const { status, text } = await postJson(this.o.readUrl, body, LOOKUP_TIMEOUT_MS)
			return names(status, text, tx.hash)
		} catch {
			return false
		}
	}

	/** Resolves to the ms from admission until the read endpoint showed the hash, or undefined if it never did. */
	private async watch(raw: Hex, tx: SentTx, stop?: AbortSignal): Promise<number | undefined> {
		const start = Date.now()
		let pushedAt = start
		let pushes = 0
		// A repricing that took the nonce ends this watch too, so these bytes never go out in its place.
		const halted = () => this.closed || stop?.aborted === true || this.claimed.get(keyOf(tx)) !== tx.hash
		while (!halted()) {
			if (await this.visibleOnRead(tx)) {
				this.note(tx, "read", `visible after ${Date.now() - start} ms`)
				return Date.now() - start
			}
			if (halted()) break
			if (Date.now() - pushedAt >= this.o.visibilityMs) {
				if (pushes === this.o.rePushes) break
				pushes++
				pushedAt = Date.now()
				const out = await this.attempt(raw, tx, 100 + pushes, LOOKUP_TIMEOUT_MS, stop)
				if (!["admitted", "known", "refused", "ambiguous"].includes(out.kind)) {
					this.note(tx, "read", `watch ended: a re-push was answered ${out.kind}`)
					return undefined
				}
			}
			await idle(this.o.visibilityPollMs)
		}
		this.note(tx, "read", this.watchEnd(tx, halted(), pushes))
		return undefined
	}

	/** The send log's words for why a watch ended. */
	private watchEnd(tx: SentTx, halted: boolean, pushes: number): string {
		if (this.claimed.get(keyOf(tx)) !== tx.hash) return "watch ended: a repricing holds its nonce"
		return halted ? "watch closed" : `not visible after ${pushes} re-pushes`
	}

	/** The ms from admission until the read endpoint showed `hash`, or undefined if it never did or the path closed. */
	visible(hash: Hex): Promise<number | undefined> {
		return this.watches.get(hash) ?? Promise.resolve(undefined)
	}

	/** Ends every visibility watch, and every send still re-sending before its next attempt. */
	close(): void {
		this.closed = true
	}
}

type Args = { method: string; params?: unknown }
type Request = (args: Args, options?: { retryCount?: number }) => Promise<unknown>
type TransportLike = (args: never) => { request: Request }

/**
 * Wraps a viem transport over the read endpoint so its `eth_sendRawTransaction` takes `path` instead, and
 * a sender's head transaction count is never below one past its last admitted send: a lagging backend
 * would otherwise have viem sign the next transaction at a nonce already used. `eth_fillTransaction`,
 * which viem 2.45 asks first and whose nonce it would take unfloored, is answered as not found (-32601),
 * so viem falls back to the count. It is generic over the transport's type, so a caller on another viem
 * copy wraps its own.
 */
export function sendThrough<T extends TransportLike>(transport: T, path: SendPath): T {
	return ((args: never) => {
		const t = transport(args)
		const request: Request = (r, o) => {
			if (r.method === "eth_fillTransaction")
				return Promise.reject(Object.assign(new Error("eth_fillTransaction is not served through the send path"), { code: -32601 }))
			if (r.method === "eth_getTransactionCount") return t.request(r, o).then((n) => path.floorCount(r.params, n))
			if (r.method !== "eth_sendRawTransaction") return t.request(r, o)
			const raw = Array.isArray(r.params) ? r.params[0] : undefined
			if (typeof raw !== "string") return Promise.reject(new SendPathError("envelope", "refused: no raw transaction"))
			return path.send(raw as Hex)
		}
		return { ...t, request }
	}) as T
}
