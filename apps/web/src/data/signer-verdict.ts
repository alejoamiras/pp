import { BridgeFailure, type UiCode } from "./errors"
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
	SIGNER_CHECK_TIMED_OUT: "unreachable",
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

/**
 * Throws the page's verdict on the signer while it stands, as that verdict's code. A step past its own check meets it
 * as its signing request leaves and as it hands a transaction to the wallet: a verdict another step wrote meanwhile
 * stops it there, since the page then says it sends nothing more through the signer.
 * @throws BridgeFailure with the verdict's code
 */
export function stopForVerdict(watch: Pick<SignerWatch, "verdict">): void {
	const standing = watch.verdict()
	if (standing !== null) throw new BridgeFailure(standing.code)
}

const same = (a: SignerVerdict | null, b: SignerVerdict | null) => a?.kind === b?.kind && a?.code === b?.code

/**
 * The page's one signer check over `read`, and the watch over it.
 * - A call while a check is out joins it, so no two checks overlap, whoever starts them.
 * - A check that has not settled after `SIGNER_DEADLINE_MS` fails with `timedOut()`, and lets go: the next call starts
 *   a new one.
 * - Each check has a generation, and only the latest writes the verdict, so an answer that lands after its check was
 *   superseded writes nothing.
 * - `observer()`, taken as a step past the key read starts (such as the signing request), gives the writer for that
 *   step's failure. It writes the verdict the failure implies as the latest word, over a check still out; it writes
 *   nothing if, after the step started, a current check's answer or another step's failure reached the verdict, since
 *   that answer is newer. One attempt's failure and a superseded check reach nothing. A success there clears nothing.
 * `classify` names a failure's code as the check's callers see it.
 */
export function signerCheck<K>(
	read: () => Promise<K>,
	o: { timer: Timer; classify(err: unknown): UiCode | null; timedOut(): unknown; deadlineMs?: number },
): { run(): Promise<K>; watch: SignerWatch; observer(): (err: unknown) => void } {
	let verdict: SignerVerdict | null = null
	let out: Promise<K> | null = null
	let generation = 0
	// Counts the answers that reached the verdict: a current check's, a step failure's; not one attempt's or a superseded one.
	let answers = 0
	const listeners = new Set<() => void>()
	const notify = () => {
		for (const f of [...listeners]) f()
	}
	const write = (gen: number, next: SignerVerdict | null) => {
		if (gen !== generation) return
		answers++
		if (same(verdict, next)) return
		verdict = next
		notify()
	}
	const verdictOf = (err: unknown): SignerVerdict | undefined => {
		const code = o.classify(err)
		const kind = code === null ? undefined : KINDS[code]
		return code === null || kind === undefined ? undefined : { kind, code }
	}

	function run(): Promise<K> {
		if (out !== null) return out
		const gen = ++generation
		const stop = new AbortController()
		let begin: (answer: Promise<K>) => void = () => {}
		const answer = new Promise<K>((resolve) => {
			begin = resolve
		})
		const deadline = o.timer.sleep(o.deadlineMs ?? SIGNER_DEADLINE_MS, stop.signal).then((elapsed) => {
			if (elapsed) throw o.timedOut()
			return new Promise<never>(() => {})
		})
		const checked = Promise.race([answer, deadline]).then(
			(k) => {
				write(gen, null)
				return k
			},
			(err: unknown) => {
				const next = verdictOf(err)
				if (next !== undefined) write(gen, next)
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
		// Read once `out` is set, so a read that asks for a check itself joins this one, and one that throws at once fails it.
		try {
			begin(read())
		} catch (err) {
			begin(Promise.reject(err))
		}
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
	const observer = () => {
		const since = answers
		return (err: unknown) => {
			const next = verdictOf(err)
			if (next === undefined || answers !== since) return
			write(++generation, next)
		}
	}
	return { run, watch, observer }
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
