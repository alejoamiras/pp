import type { UiCode } from "./errors"
import type { Timer } from "./ports"

/** Why the page's last check of the enclave signer failed, by what can mend it. */
export type SignerVerdictKind = "untrusted" | "unpinned" | "unreachable"

export interface SignerVerdict {
	readonly kind: SignerVerdictKind
	readonly code: UiCode
}

/** The codes that set a verdict; any other failure is one attempt's, and leaves the verdict as it was. */
const KINDS: Partial<Record<UiCode, SignerVerdictKind>> = {
	SIGNER_UNTRUSTED: "untrusted",
	SIGNER_UNPINNED: "unpinned",
	SIGNER_UNREACHABLE: "unreachable",
}

/** How long a check may take before it fails as unreachable. */
export const SIGNER_DEADLINE_MS = 20_000

/**
 * The page's verdict on the enclave signer, from its latest check, for the page's life. It decides only what screens
 * offer, and is never a pass: preflight, the check before every spend and every seal run a check of their own, whatever
 * it says. `null` once a check passes, which is the only way it clears.
 */
export interface SignerWatch {
	verdict(): SignerVerdict | null
	/** Whether a check is out; no second one starts while it is. */
	checking(): boolean
	/** Called after every change of `verdict` or `checking`. */
	subscribe(listener: () => void): () => void
	/** Runs a check, or joins the one out, and settles once it has written its verdict; never rejects. */
	check(): Promise<void>
}

const same = (a: SignerVerdict | null, b: SignerVerdict | null) => a?.kind === b?.kind && a?.code === b?.code

/**
 * The page's one signer check over `read`, and the watch over it.
 * - A call while a check is out joins it, so no two checks overlap, whoever starts them.
 * - A check that has not settled after `SIGNER_DEADLINE_MS` fails with `timedOut()`, and lets go: the next call starts
 *   a new one.
 * - Each check has a generation, and only the latest writes the verdict, so an answer that lands after its check was
 *   superseded writes nothing.
 * `classify` names a failure's code as the check's callers see it.
 */
export function signerCheck<K>(
	read: () => Promise<K>,
	o: { timer: Timer; classify(err: unknown): UiCode | null; timedOut(): unknown; deadlineMs?: number },
): { run(): Promise<K>; watch: SignerWatch } {
	let verdict: SignerVerdict | null = null
	let out: Promise<K> | null = null
	let generation = 0
	const listeners = new Set<() => void>()
	const notify = () => {
		for (const f of [...listeners]) f()
	}
	const write = (gen: number, next: SignerVerdict | null) => {
		if (gen !== generation || same(verdict, next)) return
		verdict = next
		notify()
	}

	function run(): Promise<K> {
		if (out !== null) return out
		const gen = ++generation
		const stop = new AbortController()
		const deadline = o.timer.sleep(o.deadlineMs ?? SIGNER_DEADLINE_MS, stop.signal).then((elapsed) => {
			if (elapsed) throw o.timedOut()
			return new Promise<never>(() => {})
		})
		const checked = Promise.race([read(), deadline]).then(
			(k) => {
				write(gen, null)
				return k
			},
			(err: unknown) => {
				const code = o.classify(err)
				const kind = code === null ? undefined : KINDS[code]
				if (code !== null && kind !== undefined) write(gen, { kind, code })
				throw err
			},
		)
		const settled = checked.finally(() => {
			stop.abort()
			if (out === settled) {
				out = null
				notify()
			}
		})
		out = settled
		notify()
		return settled
	}

	const watch: SignerWatch = {
		verdict: () => verdict,
		checking: () => out !== null,
		subscribe(listener) {
			listeners.add(listener)
			return () => void listeners.delete(listener)
		},
		check: () =>
			run().then(
				() => undefined,
				() => undefined,
			),
	}
	return { run, watch }
}

/**
 * A watch for a check that loads later: clear, with nothing to check, until `attach` hands it the real one, which it
 * forwards from then on. Only the first `attach` counts.
 */
export function watchRelay(): { watch: SignerWatch; attach(inner: SignerWatch): void } {
	let inner: SignerWatch | null = null
	const listeners = new Set<() => void>()
	const notify = () => {
		for (const f of [...listeners]) f()
	}
	return {
		attach(w) {
			if (inner !== null) return
			inner = w
			w.subscribe(notify)
			notify()
		},
		watch: {
			verdict: () => inner?.verdict() ?? null,
			checking: () => inner?.checking() ?? false,
			subscribe(listener) {
				listeners.add(listener)
				return () => void listeners.delete(listener)
			},
			check: () => inner?.check() ?? Promise.resolve(),
		},
	}
}
