/**
 * At most `size` reads in flight; a waiting read with a higher `rank` starts first, equal ranks in the
 * order they came. A read that rejects frees its slot like one that resolves.
 */
export function readLimiter(size: number): <T>(rank: bigint, read: () => Promise<T>) => Promise<T> {
	let running = 0
	let arrived = 0
	const waiting: { rank: bigint; order: number; start(): void }[] = []
	const next = () => {
		while (running < size && waiting.length > 0) {
			let best = 0
			for (let i = 1; i < waiting.length; i++) {
				const w = waiting[i] as (typeof waiting)[number]
				const b = waiting[best] as (typeof waiting)[number]
				if (w.rank > b.rank || (w.rank === b.rank && w.order < b.order)) best = i
			}
			const [chosen] = waiting.splice(best, 1)
			running++
			chosen?.start()
		}
	}
	return <T>(rank: bigint, read: () => Promise<T>) =>
		new Promise<T>((resolve, reject) => {
			const start = () => {
				Promise.resolve()
					.then(read)
					.then(resolve, reject)
					.finally(() => {
						running--
						next()
					})
			}
			waiting.push({ rank, order: arrived++, start })
			next()
		})
}
