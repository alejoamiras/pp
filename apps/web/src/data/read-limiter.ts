type Waiting = { lane: string; rank: bigint; order: number; start(): void }

/**
 * At most `size` reads in flight, each in a lane. While reads of two lanes wait, a lane holding `size - 1` slots takes no
 * more, and the lane whose last read started longer ago starts next; within a lane, the highest `rank` starts first,
 * equal ranks in the order they came. So no lane's backlog holds back another's. A read that rejects frees its slot like
 * one that resolves.
 */
export function readLimiter(size: number): <T>(lane: string, rank: bigint, read: () => Promise<T>) => Promise<T> {
	let running = 0
	let arrived = 0
	let turns = 0
	const busy = new Map<string, number>()
	const lastTurn = new Map<string, number>()
	const waiting: Waiting[] = []
	const ahead = (w: Waiting, b: Waiting) => {
		const [tw, tb] = [lastTurn.get(w.lane) ?? -1, lastTurn.get(b.lane) ?? -1]
		if (w.lane !== b.lane && tw !== tb) return tw < tb
		return w.rank > b.rank || (w.rank === b.rank && w.order < b.order)
	}
	const pick = (): Waiting | undefined => {
		const shared = size > 1 && new Set(waiting.map((w) => w.lane)).size > 1
		let best: Waiting | undefined
		for (const w of waiting) {
			if (shared && (busy.get(w.lane) ?? 0) >= size - 1) continue
			if (best === undefined || ahead(w, best)) best = w
		}
		return best
	}
	const next = () => {
		while (running < size) {
			const chosen = pick()
			if (chosen === undefined) return
			waiting.splice(waiting.indexOf(chosen), 1)
			running++
			busy.set(chosen.lane, (busy.get(chosen.lane) ?? 0) + 1)
			lastTurn.set(chosen.lane, turns++)
			chosen.start()
		}
	}
	return <T>(lane: string, rank: bigint, read: () => Promise<T>) =>
		new Promise<T>((resolve, reject) => {
			const start = () => {
				Promise.resolve()
					.then(read)
					.then(resolve, reject)
					.finally(() => {
						running--
						busy.set(lane, (busy.get(lane) ?? 1) - 1)
						next()
					})
			}
			waiting.push({ lane, rank, order: arrived++, start })
			next()
		})
}

/**
 * `run`, except that a call while another for the same `key` runs joins that one. Each caller's `hear` first hears all
 * that the running call reported, then each later report, so a caller that joins late misses nothing.
 */
export function joinedReports<A, R, T>(
	key: (a: A) => string,
	run: (a: A, report: (items: readonly R[]) => void) => Promise<T>,
): (a: A, hear?: (items: readonly R[]) => void) => Promise<T> {
	const running = new Map<string, { reported: R[]; hearing: Set<(items: readonly R[]) => void>; done: Promise<T> }>()
	return (a, hear) => {
		const k = key(a)
		let r = running.get(k)
		if (r === undefined) {
			const reported: R[] = []
			const hearing = new Set<(items: readonly R[]) => void>()
			const done = run(a, (items) => {
				for (const i of items) reported.push(i)
				for (const h of hearing) h(items)
			}).finally(() => running.delete(k))
			r = { reported, hearing, done }
			running.set(k, r)
		}
		if (hear) {
			if (r.reported.length > 0) hear(r.reported.slice())
			r.hearing.add(hear)
		}
		return r.done
	}
}

/** `call`, except that a call while another for the same `key` is queued or running joins that one. */
export function coalesced<A extends unknown[], T>(key: (...a: A) => string, call: (...a: A) => Promise<T>): (...a: A) => Promise<T> {
	const running = new Map<string, Promise<T>>()
	return (...a) => {
		const k = key(...a)
		const joined = running.get(k)
		if (joined !== undefined) return joined
		const started = call(...a).finally(() => running.delete(k))
		running.set(k, started)
		return started
	}
}
