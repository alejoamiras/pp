/** The canary's waits on the node and the wallet, which outlast a short run of failed reads. */
import { RegistryAddressError, SnapshotError } from "@pp/label-paths"
import { CanaryError, outcomeOf } from "../report"

/** Consecutive failed reads a wait absorbs; the next one ends it. */
export const MAX_FAULTS = 5

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Whether a read failed on what it was given or what it got, which no later read can undo: a snapshot or
 * record failing its checks, or a class the canary assigned, `BOT_SNAPSHOT` among them (the bot answers only
 * 200, 404 or 405, so another status is no transient fault).
 */
const isVerdict = (e: unknown): boolean => e instanceof CanaryError || e instanceof SnapshotError || e instanceof RegistryAddressError

export type Reread<T> = {
	read(): Promise<T>
	done(v: T): boolean
	/** Whether the wait is over, asked after each answered read that `done` rejects, with the reads so far, failed ones included. */
	over(reads: number): boolean
	pauseMs: number
	/** The class and detail of the error that ends the wait once it is over. */
	errorClass: string
	what: string
	log(line: string): void
}

/**
 * Reads `pauseMs` apart until `done` holds. A read that throws is logged and read again: it counts toward
 * the wait's reads but never ends the wait as its time-out, and more than `MAX_FAULTS` in a row end it. A
 * verdict (`isVerdict`) ends it at once, as thrown.
 * @returns the first value `done` accepts
 * @throws CanaryError `errorClass` once `over` holds; `READ_FAULT` naming the last fault after more than
 * `MAX_FAULTS` failed reads in a row; a verdict as the read threw it
 */
export async function rereadUntil<T>(o: Reread<T>): Promise<T> {
	let faults = 0
	for (let reads = 1; ; reads++) {
		let v: T
		try {
			v = await o.read()
		} catch (e) {
			if (isVerdict(e)) throw e
			// Named by class alone: a library's message can carry the endpoint it called.
			const name = outcomeOf(e).errorClass ?? "Error"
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
		if (o.over(reads)) throw new CanaryError("FAILED", o.errorClass, o.what)
		await sleep(o.pauseMs)
	}
}
