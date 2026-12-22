import { useEffect, useState, useSyncExternalStore } from "react"
import type { WaitingWallet, WalletWait } from "../data/wallet-waits"
import { useApp } from "./context"

/** After this long on a call a person must act on, the page says it is still waiting; the call keeps waiting. */
export const STILL_WAITING_MS = 60_000

export const STILL_WAITING: Record<WaitingWallet, string> = {
	// At 60 s an Aztec wallet may show no request: a web wallet still loading its own code, or a wallet proving
	// a transaction already approved.
	aztec: "Still waiting for your Aztec wallet. If it shows a request, answer it there. Otherwise it may still be loading its code, or proving a transaction you already approved.",
	ethereum: "Still waiting for your Ethereum wallet; check its window.",
}

/** The wallet whose oldest open call a person must act on has waited `STILL_WAITING_MS` or more, else `null`. */
export function useStillWaiting(): WaitingWallet | null {
	const { source } = useApp()
	const { walletWaits: waits, timer } = source
	const oldest = useSyncExternalStore(waits.subscribe, waits.oldest)
	const [due, setDue] = useState<WalletWait | null>(null)
	useEffect(() => {
		if (oldest === null) return
		const stop = new AbortController()
		const left = oldest.since + STILL_WAITING_MS - timer.now()
		void timer.sleep(Math.max(0, left), stop.signal).then((slept) => slept && setDue(oldest))
		return () => stop.abort()
	}, [oldest, timer])
	return oldest !== null && due === oldest ? oldest.wallet : null
}

/** One line while a call a person must act on has waited too long: most often its window is behind others. */
export function StillWaiting({ className = "" }: { className?: string }) {
	const wallet = useStillWaiting()
	if (wallet === null) return null
	return (
		<p role="status" data-testid="still-waiting" className={`text-meta font-semibold text-ink-2 ${className}`}>
			{STILL_WAITING[wallet]}
		</p>
	)
}
