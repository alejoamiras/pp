import { BaseError, HttpRequestError, hexToBigInt, type PublicClient, ResponseBodyTooLargeError, RpcRequestError, TimeoutError } from "viem"
import { BlockNotServedError } from "./lagging"

/** A scan's use of a {@link FinalWindows}: the key its windows are kept under, and the finalized block they may reach. */
export type ScanMemory = { windows: FinalWindows; key: string; finalized: bigint }

/** L1's finalized block; `undefined` when the endpoint refuses the read or names none. */
async function finalizedBlock(c: Pick<PublicClient, "request">): Promise<bigint | undefined> {
	try {
		const n = (await c.request({ method: "eth_getBlockByNumber", params: ["finalized", false] }))?.number
		return typeof n === "string" ? hexToBigInt(n) : undefined
	} catch {
		return undefined
	}
}

/**
 * Whether `e` is a read that failed (an HTTP or JSON-RPC error, a timeout, a body past its cap, a lagging backend),
 * which says nothing of a log.
 */
const isReadFailure = (e: unknown): boolean =>
	e instanceof BlockNotServedError ||
	(e instanceof BaseError &&
		e.walk(
			(x) =>
				x instanceof HttpRequestError ||
				x instanceof RpcRequestError ||
				x instanceof TimeoutError ||
				x instanceof ResponseBodyTooLargeError,
		) !== null)

/**
 * A client's memory of the log windows L1 has finalized, whose answers cannot change, so a later scan of the same key
 * starts above them. In memory only, lost on reload; one entry per scan key a session reads, each holding that key's
 * few logs. A key whose answer from memory its caller finds contradicted, or whose run throws for anything but a failed
 * read, is dropped and scanned live, as without this memory, for the rest of the session. The one limit: an endpoint
 * that names as finalized a block that is not, or answers a finalized window from a fork L1 did not finalize, is
 * believed until a reload.
 */
export class FinalWindows {
	readonly #kept = new Map<string, { to: bigint; logs: readonly unknown[] }>()
	readonly #live = new Set<string>()
	#final?: { head: bigint; read: Promise<bigint | undefined> }

	/** What is kept of `key`: every window from its scan's start through `to`, and their unremoved logs. */
	kept(key: string): { to: bigint; logs: readonly unknown[] } | undefined {
		return this.#kept.get(key)
	}

	/** Keeps window `lo`–`hi` of `key`'s scan from `from` when it extends what is kept with no gap; a concurrent scan's copy is ignored. */
	keep(key: string, from: bigint, lo: bigint, hi: bigint, logs: readonly unknown[]): void {
		const k = this.#kept.get(key)
		if (this.#live.has(key) || (k ? k.to + 1n : from) !== lo) return
		this.#kept.set(key, { to: hi, logs: [...(k?.logs ?? []), ...logs] })
	}

	/** The finalized block, at most `head`, read once per head above every one seen; a miss means no memory until then. */
	#finalized(c: Pick<PublicClient, "request">, head: bigint): Promise<bigint | undefined> {
		if (!this.#final || head > this.#final.head) this.#final = { head, read: finalizedBlock(c) }
		return this.#final.read.then((f) => (f === undefined || f < head ? f : head))
	}

	/**
	 * `run` with `key`'s memory; without it while the endpoint names no finalized block or once the key is live. A run
	 * whose result does not `fit`, or that throws for anything but a failed read, makes the key live, and when kept
	 * windows answered it, runs again live.
	 */
	async scan<T>(
		c: Pick<PublicClient, "request">,
		key: string,
		head: bigint,
		run: (memory?: ScanMemory) => Promise<T>,
		fits: (t: T) => boolean,
	): Promise<T> {
		const finalized = this.#live.has(key) ? undefined : await this.#finalized(c, head)
		if (finalized === undefined) return run()
		const used = this.#kept.has(key)
		try {
			const t = await run({ windows: this, key, finalized })
			if (fits(t)) return t
			this.#goLive(key)
			return used ? run() : t
		} catch (e) {
			if (isReadFailure(e)) throw e
			this.#goLive(key)
			if (used) return run()
			throw e
		}
	}

	#goLive(key: string): void {
		this.#live.add(key)
		this.#kept.delete(key)
	}
}
