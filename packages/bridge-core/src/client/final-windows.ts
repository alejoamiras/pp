import { hexToBigInt, type PublicClient } from "viem"
import { BridgeClientError } from "./errors"

/** One scan key's memory: every window from the scan's start through `to`, each at or below a finalized block, and their unremoved logs. */
type Kept = { to: bigint; logs: readonly unknown[] }

/** A scan's use of a {@link FinalWindows}: the key its windows are kept under, and the finalized block they may reach. */
export type ScanMemory = { windows: FinalWindows; key: string; finalized: bigint }

/** L1's finalized block, at most `head`; `undefined` when the endpoint refuses the read or names none. */
async function finalizedBlock(c: Pick<PublicClient, "request">, head: bigint): Promise<bigint | undefined> {
	try {
		const n = (await c.request({ method: "eth_getBlockByNumber", params: ["finalized", false] }))?.number
		if (typeof n !== "string") return undefined
		const finalized = hexToBigInt(n)
		return finalized < head ? finalized : head
	} catch {
		return undefined
	}
}

/**
 * A client's memory of the log windows L1 has finalized, whose answers cannot change, so a later scan of the same key
 * starts above them. In memory only, lost on reload; one entry per scan key a session reads, each holding that key's
 * few logs. A finalized answer an endpoint gave short stays wrong for the session, unlike a live one, so a result its
 * caller finds contradicted (a spent nullifier with no event, a paid exit with none, an event that fits no intent)
 * drops the key and scans again from the start, once per key per session.
 */
export class FinalWindows {
	readonly #kept = new Map<string, Kept>()
	readonly #rescanned = new Set<string>()
	#last?: { head: bigint; finalized: Promise<bigint | undefined> }

	/** What is kept of `key`. */
	kept(key: string): Kept | undefined {
		return this.#kept.get(key)
	}

	/** Keeps window `lo`–`hi` of `key`'s scan from `from` when it extends what is kept with no gap; a concurrent scan's copy is ignored. */
	keep(key: string, from: bigint, lo: bigint, hi: bigint, logs: readonly unknown[]): void {
		const k = this.#kept.get(key)
		if ((k ? k.to + 1n : from) !== lo) return
		this.#kept.set(key, { to: hi, logs: [...(k?.logs ?? []), ...logs] })
	}

	/**
	 * `run` with `key`'s memory, the finalized block read once per new `head`; with none when the endpoint names no
	 * finalized block, so such an endpoint scans as without this memory. A result that does not `fit`, or a thrown
	 * `RPC_INCONSISTENT`, from a run that used kept windows drops them and runs again from the start, once per key.
	 */
	async scan<T>(
		c: Pick<PublicClient, "request">,
		key: string,
		head: bigint,
		run: (memory?: ScanMemory) => Promise<T>,
		fits: (t: T) => boolean,
	): Promise<T> {
		if (this.#last?.head !== head) this.#last = { head, finalized: finalizedBlock(c, head) }
		const finalized = await this.#last.finalized
		if (finalized === undefined) return run()
		const memory = { windows: this, key, finalized }
		const doubtable = this.#kept.has(key) && !this.#rescanned.has(key)
		try {
			const t = await run(memory)
			if (!doubtable || fits(t)) return t
		} catch (e) {
			if (!doubtable || !(e instanceof BridgeClientError && e.code === "RPC_INCONSISTENT")) throw e
		}
		this.#rescanned.add(key)
		this.#kept.delete(key)
		return run(memory)
	}
}
