/**
 * How one public amount is split across notes or labels so that no part equals the whole value of what it spends:
 * such a part can be matched to the deposit or bridge that funded it. Pure; the caller draws each source's margin.
 */

/**
 * What a split may take from one source: `value`, all it holds (a part of `value` drains it), and `room`, the most
 * a part takes while leaving change, below `value` and 0 when it cannot pay without draining.
 */
export interface Source {
	value: bigint
	room: bigint
}

/** Margins drawn per source, in parts per million: from 1% to 5%. */
export const MARGIN_PPM = { min: 10_000n, max: 50_000n } as const

const PPM = 1_000_000n

/** Sources the forced branch searches; past this many it keeps the largest by value and by room. */
const MAX_SEARCH = 16

/** Significant digits a part capped at its room keeps. */
const DIGITS = 3

/** `x`, positive, rounded down to its leading `DIGITS` digits: a base unit when it has no more. */
function leading(x: bigint): bigint {
	const unit = 10n ** BigInt(Math.max(x.toString().length - DIGITS, 0))
	return (x / unit) * unit
}

/**
 * `room` for a source holding `value`: `value` less a margin of `ppm` parts per million of it plus `floor`, rounded
 * down to its leading 3 digits. A fixed margin could be inverted (part ÷ 0.99 gives the deposit back), and so could a
 * fixed floor standing in for it (part + floor); a drawn share, with the low digits cut relative to the part's own
 * size, leaves no low digit of the value in the part, whatever the asset's decimals or price.
 * @throws RangeError for a `ppm` outside `MARGIN_PPM` or a negative `floor`
 */
export function roomOf(value: bigint, ppm: bigint, floor = 0n): bigint {
	if (ppm < MARGIN_PPM.min || ppm > MARGIN_PPM.max) throw new RangeError("a margin is 1% to 5%")
	if (floor < 0n) throw new RangeError("a margin's floor is not negative")
	// The drawn share rounds up, so a source of any size keeps at least one base unit of it.
	const left = value - (value * ppm + PPM - 1n) / PPM - floor
	return left > 0n ? leading(left) : 0n
}

/**
 * One margin per key, drawn once from `draw` (uniform in [0, 1)) and kept for this object's life, so a plan made
 * again for the same sources, as a form re-renders and its submit re-plans, splits alike. A key names one value of
 * one source: a source spent in part comes back under another key, so two of its parts never share a margin that
 * their ratio would give away.
 */
export function margins(draw: () => number): (key: string) => bigint {
	const drawn = new Map<string, bigint>()
	const span = Number(MARGIN_PPM.max - MARGIN_PPM.min) + 1
	return (key) => {
		let ppm = drawn.get(key)
		if (ppm === undefined) {
			const u = draw()
			if (!(u >= 0 && u < 1)) throw new RangeError("a draw is in [0, 1)")
			ppm = MARGIN_PPM.min + BigInt(Math.floor(u * span))
			drawn.set(key, ppm)
		}
		return ppm
	}
}

/** A uniform draw in [0, 1) from the platform's cryptographic generator. */
export function cryptoDraw(): number {
	const [word] = crypto.getRandomValues(new Uint32Array(1))
	return (word as number) / 2 ** 32
}

/**
 * What each of `caps` pays of `amount` in even shares, up to its cap: a source pays its whole cap only when the
 * share, lifted by the smaller caps' shortfall, reaches it; the rest pay the share rounded down, and the base units
 * left over go one each to the largest caps (the later on a tie), so no part exceeds its cap and none is below the
 * smaller of the least cap and `amount / caps.length`, rounded down. `amount` is at most the caps' sum.
 */
export function payEvenShares(caps: readonly bigint[], amount: bigint): bigint[] {
	const order = caps.map((cap, i) => ({ cap, i })).sort((a, b) => (a.cap !== b.cap ? (a.cap < b.cap ? -1 : 1) : a.i - b.i))
	const pays = caps.map(() => 0n)
	let left = amount
	let k = 0
	for (; k < order.length; k++) {
		const { cap, i } = order[k] as { cap: bigint; i: number }
		if (cap * BigInt(order.length - k) > left) break
		pays[i] = cap
		left -= cap
	}
	const rest = order.slice(k).reverse()
	const n = BigInt(rest.length)
	rest.forEach(({ i }, j) => {
		pays[i] = left / n + (BigInt(j) < left % n ? 1n : 0n)
	})
	return pays
}

const total = (xs: readonly bigint[]) => xs.reduce((t, x) => t + x, 0n)

/** Indices of `sources` ordered by `key` descending, ties by index, so equal sources always split alike. */
const ranked = (sources: readonly Source[], key: (s: Source) => bigint) =>
	sources
		.map((s, i) => ({ k: key(s), i }))
		.sort((a, b) => (a.k !== b.k ? (a.k > b.k ? -1 : 1) : a.i - b.i))
		.map((e) => e.i)

/** The most a split of `sources` moves with no part draining, in at most `maxParts` parts. */
export function undrainedMax(sources: readonly Source[], maxParts = sources.length): bigint {
	return total(
		ranked(sources, (s) => s.room)
			.slice(0, maxParts)
			.map((i) => (sources[i] as Source).room),
	)
}

/** The most a split of `sources` moves, draining as it must, in at most `maxParts` parts. */
export function drainedMax(sources: readonly Source[], maxParts = sources.length): bigint {
	return total(
		ranked(sources, (s) => s.value)
			.slice(0, maxParts)
			.map((i) => (sources[i] as Source).value),
	)
}

type Choice = { set: number[]; exposed: number[]; slack: bigint }

/** Whether `a` exposes fewer parts, then leaves them further below their values, then uses fewer sources. */
function better(a: Choice, b: Choice | null): boolean {
	if (b === null) return true
	if (a.exposed.length !== b.exposed.length) return a.exposed.length < b.exposed.length
	if (a.slack !== b.slack) return a.slack > b.slack
	return a.set.length < b.set.length
}

/**
 * For the sources `set`, which together cover `amount` only past their room: the fewest to expose, those with the
 * most room to their value first, and how far their values reach past `amount` (`slack`).
 */
function exposing(sources: readonly Source[], set: readonly number[], amount: bigint): Choice | null {
	const gain = (i: number) => (sources[i] as Source).value - (sources[i] as Source).room
	let need = amount - total(set.map((i) => (sources[i] as Source).room))
	const exposed: number[] = []
	for (const i of [...set].sort((a, b) => (gain(a) !== gain(b) ? (gain(a) > gain(b) ? -1 : 1) : a - b))) {
		if (need <= 0n) break
		exposed.push(i)
		need -= gain(i)
	}
	return need <= 0n ? { set: [...set], exposed, slack: -need } : null
}

/** The sources the forced branch searches: every one, or the largest by value and by room. */
function searched(sources: readonly Source[]): number[] {
	if (sources.length <= MAX_SEARCH) return sources.map((_, i) => i)
	const half = MAX_SEARCH / 2
	return [...new Set([...ranked(sources, (s) => s.value).slice(0, half), ...ranked(sources, (s) => s.room).slice(0, half)])]
}

/** Each subset of `among` of 1 to `most` members, smallest first. */
function* subsets(among: readonly number[], most: number): Generator<number[]> {
	for (let mask = 1; mask < 1 << among.length; mask++) {
		const set = among.filter((_, b) => (mask >> b) & 1)
		if (set.length <= most) yield set
	}
}

/**
 * The forced split: of the sets of at most `maxParts` sources, the one that exposes the fewest parts, then by the
 * least. Its unexposed sources pay their room; its exposed ones share the rest evenly up to their values, so each
 * stays below its value unless the amount takes it.
 */
function forced(sources: readonly Source[], amount: bigint, maxParts: number): bigint[] {
	let best: Choice | null = null
	for (const set of subsets(searched(sources), maxParts)) {
		const c = exposing(sources, set, amount)
		if (c && better(c, best)) best = c
	}
	// The largest values always cover an amount within `drainedMax`, should the search hold no such set.
	best ??= exposing(sources, ranked(sources, (s) => s.value).slice(0, maxParts), amount) as Choice
	const pays = sources.map(() => 0n)
	for (const i of best.set) pays[i] = (sources[i] as Source).room
	const gains = best.exposed.map((i) => (sources[i] as Source).value - (sources[i] as Source).room)
	const over = amount - total(best.set.map((i) => (sources[i] as Source).room))
	for (const [j, p] of payEvenShares(gains, over).entries()) pays[best.exposed[j] as number] += p
	return pays
}

/**
 * What each of `sources` pays of `amount`, in at most `maxParts` parts, so that no part takes more than its source's
 * room wherever that can be: the fewest sources whose room covers `amount`, sharing it evenly up to their room. Only
 * an amount past `undrainedMax` takes parts past their room (`forced`). 0 is no part.
 * @throws RangeError for an `amount` of 0 or less or past `drainedMax`
 */
export function splitWithoutDraining(sources: readonly Source[], amount: bigint, maxParts = sources.length): bigint[] {
	if (amount <= 0n || amount > drainedMax(sources, maxParts)) throw new RangeError("the amount is outside what the sources move")
	const room = (i: number) => (sources[i] as Source).room
	const byRoom = ranked(sources, (s) => s.room).slice(0, maxParts)
	let k = 0
	for (let covered = 0n; k < byRoom.length && covered < amount; k++) covered += room(byRoom[k] as number)
	const roomy = byRoom.slice(0, k)
	if (total(roomy.map(room)) < amount) return forced(sources, amount, maxParts)
	const pays = sources.map(() => 0n)
	for (const [j, p] of payEvenShares(roomy.map(room), amount).entries()) pays[roomy[j] as number] = p
	return pays
}
