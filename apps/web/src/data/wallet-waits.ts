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
	/** Runs `call`, counted as waiting on a person in `wallet` until it settles; its answer or error passes through. */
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
		async track(wallet, call) {
			const w: WalletWait = { wallet, since: timer.now() }
			open.add(w)
			changed()
			try {
				return await call()
			} finally {
				open.delete(w)
				changed()
			}
		},
		oldest: () => open.values().next().value ?? null,
		subscribe(f) {
			subs.add(f)
			return () => void subs.delete(f)
		},
	}
}
