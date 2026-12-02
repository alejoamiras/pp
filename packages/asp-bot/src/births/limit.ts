/** A read the limiter never started, because an earlier one failed. */
export class Skipped extends Error {
	constructor() {
		super("not read: an earlier read of this tick failed")
	}
}

/**
 * Runs at most `max` reads at once. After the first failure it starts no read: the waiting ones reject with
 * `Skipped`, and the ones in flight run to their end, so a tick that awaits all of them leaves nothing behind.
 */
export class Limiter {
	private active = 0
	private readonly waiting: (() => void)[] = []
	/** The first failure, once a read has failed. */
	failure: { error: unknown } | undefined

	constructor(private readonly max: number) {}

	async run<T>(read: () => Promise<T>): Promise<T> {
		while (this.active >= this.max && !this.failure) await new Promise<void>((wake) => this.waiting.push(wake))
		if (this.failure) {
			this.waiting.shift()?.()
			throw new Skipped()
		}
		this.active++
		try {
			return await read()
		} catch (e) {
			this.failure ??= { error: e }
			throw e
		} finally {
			this.active--
			this.waiting.shift()?.()
		}
	}
}
