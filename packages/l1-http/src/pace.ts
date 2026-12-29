/** The first wait after a rate refusal, doubled each time; each wait is drawn from its upper half. */
export const RATE_LIMIT_FIRST_WAIT_MS = 500

/**
 * The longest wait one refusal's doubling sets on an endpoint's pace. A read waits for the pace inside its attempt's
 * timeout, and the shortest timeout a caller sets is 10 s; a Retry-After is held to its own bound, 5 s by default.
 */
const MAX_PACE_WAIT_MS = 5_000

/** Resolves after `ms`, or rejects with `signal`'s reason once it aborts. */
export function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason)
		const done = () => {
			signal?.removeEventListener("abort", stop)
			resolve()
		}
		const timer = setTimeout(done, ms)
		const stop = () => {
			clearTimeout(timer)
			reject(signal?.reason)
		}
		signal?.addEventListener("abort", stop, { once: true })
	})
}

/** A jittered wait from the upper half of `wait`. */
export const jittered = (wait: number): number => wait / 2 + (Math.random() * wait) / 2

/**
 * One endpoint's pace for reads: the time before which no read to it is sent, which each refusal for rate moves out. A
 * refusal of a read sent after the pace last moved moves it by the longer of its Retry-After and a jittered wait that
 * doubles each time; one of a read sent before only by its Retry-After, so reads refused together count once. An
 * answer to a read sent since the pace last moved starts the doubling again.
 */
export class Pace {
	#notBefore = 0
	#wait = RATE_LIMIT_FIRST_WAIT_MS
	#moved = Number.NEGATIVE_INFINITY

	/** How long until a read may be sent, in ms. */
	left(): number {
		return Math.max(0, this.#notBefore - performance.now())
	}

	/** Waits until a read may be sent, and resolves to when; rejects with `signal`'s reason once it aborts. */
	async ready(signal: AbortSignal | null | undefined): Promise<number> {
		for (let left = this.left(); left > 0; left = this.left()) await pause(left, signal)
		return performance.now()
	}

	/** A refusal for rate of a read sent at `sentAt`, naming a wait of `retryAfterMs`. */
	refused(sentAt: number, retryAfterMs: number): void {
		const now = performance.now()
		const fresh = sentAt >= this.#moved
		this.#notBefore = Math.max(this.#notBefore, now + (fresh ? Math.max(retryAfterMs, jittered(this.#wait)) : retryAfterMs))
		if (!fresh) return
		this.#wait = Math.min(this.#wait * 2, MAX_PACE_WAIT_MS)
		this.#moved = now
	}

	/** An answer to a read sent at `sentAt`. */
	answered(sentAt: number): void {
		if (sentAt >= this.#moved) this.#wait = RATE_LIMIT_FIRST_WAIT_MS
	}
}

const paces = new Map<string, Pace>()

/** The pace of the endpoint at `url`: one per URL in this realm, shared by every client, and kept in memory only. */
export function paceOf(url: string): Pace {
	let pace = paces.get(url)
	if (!pace) {
		pace = new Pace()
		paces.set(url, pace)
	}
	return pace
}
