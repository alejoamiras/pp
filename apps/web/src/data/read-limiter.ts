type Waiting = { rank: bigint; start(): void }
/** A lane's reads in the order they came, how many slots it holds and has taken, and when it last took one. */
type Lane = { waiting: Waiting[]; busy: number; started: number; lastTurn: number }

/**
 * At most `size` reads in flight, each in a lane. While reads of two lanes wait, a lane holding `size - 1` slots takes no
 * more (with two slots or more), and the lane whose last read started longer ago starts next. Within a lane, of every
 * four reads it starts, three are its highest `rank` waiting (the earliest of equal ranks) and the fourth its oldest
 * waiting: a read is passed only by reads ranked higher or older, and starts within four of its lane's starts for each
 * older read waiting, plus four. A read that rejects frees its slot like one that resolves.
 */
export function readLimiter(size: number): <T>(lane: string, rank: bigint, read: () => Promise<T>) => Promise<T> {
	let running = 0
	let turns = 0
	const lanes = new Map<string, Lane>()
	const laneOf = (name: string): Lane => {
		const known = lanes.get(name)
		if (known) return known
		const fresh = { waiting: [], busy: 0, started: 0, lastTurn: -1 }
		lanes.set(name, fresh)
		return fresh
	}
	const nextLane = (): Lane | undefined => {
		const ready = [...lanes.values()].filter((l) => l.waiting.length > 0)
		const open = ready.length > 1 && size > 1 ? ready.filter((l) => l.busy < size - 1) : ready
		return open.reduce<Lane | undefined>((a, l) => (a === undefined || l.lastTurn < a.lastTurn ? l : a), undefined)
	}
	const take = (lane: Lane): Waiting => {
		const w = lane.waiting
		let at = 0
		if (lane.started % 4 !== 3) for (let i = 1; i < w.length; i++) if ((w[i] as Waiting).rank > (w[at] as Waiting).rank) at = i
		return w.splice(at, 1)[0] as Waiting
	}
	const next = () => {
		for (let lane = nextLane(); running < size && lane !== undefined; lane = nextLane()) {
			const chosen = take(lane)
			running++
			lane.busy++
			lane.started++
			lane.lastTurn = turns++
			chosen.start()
		}
	}
	return <T>(name: string, rank: bigint, read: () => Promise<T>) =>
		new Promise<T>((resolve, reject) => {
			const lane = laneOf(name)
			const start = () => {
				Promise.resolve()
					.then(read)
					.then(resolve, reject)
					.finally(() => {
						running--
						lane.busy--
						next()
					})
			}
			lane.waiting.push({ rank, start })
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
