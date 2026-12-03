/**
 * Wallet calls a person must act on (connecting, approving, signing, sending), counted while they wait, so the
 * page can say it is still waiting. Nothing here bounds them: past a send's handoff, waiting is the only safe
 * answer, since a retry on a false failure can send twice.
 */
import type { Timer } from "./ports"

export type WaitingWallet = "aztec" | "ethereum"

export interface WalletWait {
	readonly wallet: WaitingWallet
	/** When the call started, on the page's timer. */
	readonly since: number
}

export interface WalletWaits {
	/**
	 * Calls `call` once, counted as waiting on a person in `wallet` until its promise settles. Transparent to the
	 * caller: the same value or the same rejection reaches it, and a synchronous throw, or an answer that is not
	 * a promise, comes back as it came. The guard reads a wallet that throws at the call apart from one that rejects.
	 */
	track<T>(wallet: WaitingWallet, call: () => Promise<T>): Promise<T>
	/** The oldest call still waiting, the same object until it settles; `null` when none is. */
	oldest(): WalletWait | null
	subscribe(f: () => void): () => void
}

export function walletWaits(timer: Pick<Timer, "now">): WalletWaits {
	// In start order, as the timer is monotonic: the first is the oldest.
	const open = new Set<WalletWait>()
	const subs = new Set<() => void>()
	const changed = () => {
		for (const f of [...subs]) f()
	}
	return {
		track<T>(wallet: WaitingWallet, call: () => Promise<T>): Promise<T> {
			const w: WalletWait = { wallet, since: timer.now() }
			const done = () => {
				open.delete(w)
				changed()
			}
			open.add(w)
			changed()
			let answer: Promise<T>
			try {
				answer = call()
			} catch (err) {
				done()
				throw err
			}
			if (typeof (answer as { then?: unknown } | null)?.then !== "function") {
				done()
				return answer
			}
			return answer.then(
				(value) => {
					done()
					return value
				},
				(err: unknown) => {
					done()
					throw err
				},
			)
		},
		oldest: () => open.values().next().value ?? null,
		subscribe(f) {
			subs.add(f)
			return () => void subs.delete(f)
		},
	}
}
