/**
 * Splits a suite's test files across CI shards by measured wall-clock instead of by count or hash.
 * A file is the unit: it owns its setup (a worker, an actor pool, a chain's state), so splitting one would
 * pay that twice. Every shard computes the same plan from the same inputs, so the shards are disjoint
 * and complete. The browser suite's reporter and the bridge stack suite's sequencer both plan with it.
 */

/** Per test file (its path as the runner keys it): how many tests it had and the seconds its shard spent
 *  on it, its setup included. */
export type Durations = Readonly<Record<string, { readonly tests: number; readonly seconds: number }>>

export interface SpecFile {
	readonly file: string
	readonly tests: number
}

export interface Shard {
	readonly files: string[]
	readonly seconds: number
}

/**
 * Longest-first greedy assignment: each file, costliest first, joins the least-loaded shard (ties go to
 * the lower index, equal costs order by name). A file costs its recorded seconds per test times its
 * current test count; a file the record lacks costs the record's overall rate, or 1 s per test when the
 * record is empty, which degrades to a split by count.
 * @throws when `total` is not a positive integer or a file appears twice.
 */
export function planShards(specs: readonly SpecFile[], total: number, record: Durations): Shard[] {
	if (!Number.isInteger(total) || total < 1) throw new Error(`shard-plan: ${total} is not a shard count`)
	const known = new Map(Object.entries(record))
	let tests = 0
	let seconds = 0
	for (const entry of known.values()) {
		tests += entry.tests
		seconds += entry.seconds
	}
	const fallback = tests > 0 ? seconds / tests : 1
	const costs = new Map<string, number>()
	for (const spec of specs) {
		if (costs.has(spec.file)) throw new Error(`shard-plan: ${spec.file} is listed twice`)
		const entry = known.get(spec.file)
		const rate = entry && entry.tests > 0 ? entry.seconds / entry.tests : fallback
		costs.set(spec.file, rate * spec.tests)
	}
	const order = [...costs].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
	const shards = Array.from({ length: total }, () => ({ files: [] as string[], seconds: 0 }))
	for (const [file, cost] of order) {
		const lightest = shards.reduce((min, shard) => (shard.seconds < min.seconds ? shard : min))
		lightest.files.push(file)
		lightest.seconds += cost
	}
	return shards
}

/**
 * `planShards` for a runner that shards before it collects any test, as vitest's sequencer does: each
 * file's test count is the record's, so a recorded file costs its recorded seconds and a file the record
 * lacks costs one test at the record's rate.
 */
export function planFiles(files: readonly string[], total: number, record: Durations): Shard[] {
	return planShards(
		files.map((file) => ({ file, tests: record[file]?.tests ?? 1 })),
		total,
		record,
	)
}
