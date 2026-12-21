import { useEffect, useState, useSyncExternalStore } from "react"
import type { Timer } from "../data/ports"
import { signerRecovery } from "../data/signer-recovery"
import type { SignerVerdict, SignerWatch } from "../data/signer-verdict"

const NO_SUBSCRIPTION = () => () => {}

/** `watch`'s verdict and whether a check is out, as a render reads them; with no watch, clear and idle. */
export function useWatchedSigner(watch: SignerWatch | undefined): { verdict: SignerVerdict | null; checking: boolean } {
	const subscribe = watch?.subscribe ?? NO_SUBSCRIPTION
	const verdict = useSyncExternalStore(subscribe, () => watch?.verdict() ?? null)
	const checking = useSyncExternalStore(subscribe, () => watch?.checking() ?? false)
	return { verdict, checking }
}

const onVisibility = (f: () => void) => {
	document.addEventListener("visibilitychange", f)
	return () => document.removeEventListener("visibilitychange", f)
}

/** Whether the page is shown; anything but `hidden` counts as shown. */
export function usePageShown(): boolean {
	return useSyncExternalStore(onVisibility, () => document.visibilityState !== "hidden")
}

/**
 * The page's one automatic re-check of an unreachable signer (`signerRecovery`), running only while `active`; it ends
 * when the page leaves or the watch changes.
 */
export function useSignerRecovery(watch: SignerWatch | undefined, timer: Timer, active: boolean): void {
	const [recovery, setRecovery] = useState<ReturnType<typeof signerRecovery> | null>(null)
	useEffect(() => {
		if (watch === undefined) return
		const r = signerRecovery(watch, timer)
		setRecovery(r)
		return () => {
			r.stop()
			setRecovery(null)
		}
	}, [watch, timer])
	useEffect(() => recovery?.setActive(active), [recovery, active])
}
