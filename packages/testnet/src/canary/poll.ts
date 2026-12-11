/** The canary's waits on the node and the wallet, which outlast a short run of failed reads. */
import { CanaryError, outcomeOf } from "../report"

/** Consecutive failed reads a wait absorbs; the next one ends it. */
export const MAX_FAULTS = 5

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type Reread<T> = {
	read(): Promise<T>
	done(v: T): boolean
	/** Whether the wait is over, asked after each answered read that `done` rejects, with their count so far. */
	over(answered: number): boolean
	pauseMs: number
	/** The class and detail of the error that ends the wait once it is over. */
	errorClass: string
	what: string
	log(line: string): void
}

/**
 * Reads `pauseMs` apart until `done` holds. A read that throws is logged and read again; it is never handed
 * to `over`, so a fault never ends the wait as its time-out, and more than `MAX_FAULTS` in a row end it.
 * @returns the first value `done` accepts
 * @throws CanaryError `errorClass` once `over` holds; `READ_FAULT` naming the last fault after more than
 * `MAX_FAULTS` failed reads in a row
 */
export async function rereadUntil<T>(o: Reread<T>): Promise<T> {
	let faults = 0
	let answered = 0
	for (;;) {
		let v: T
		try {
			v = await o.read()
		} catch (e) {
			// Named by class alone: a library's message can carry the endpoint it called.
			const name = outcomeOf(e).errorClass
			faults += 1
			if (faults > MAX_FAULTS)
				throw new CanaryError(
					"FAILED",
					"READ_FAULT",
					`${faults} failed reads in a row in the ${o.errorClass} wait, the last ${name}`,
				)
			o.log(`READ_FAULT ${name} absorbed (${faults} of ${MAX_FAULTS}) by the ${o.errorClass} wait`)
			await sleep(o.pauseMs)
			continue
		}
		faults = 0
		if (o.done(v)) return v
		answered += 1
		if (o.over(answered)) throw new CanaryError("FAILED", o.errorClass, o.what)
		await sleep(o.pauseMs)
	}
}
