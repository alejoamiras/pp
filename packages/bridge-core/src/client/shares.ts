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

/** Sources a forced drain chooses among; past this, its exhaustive search would not stay instant. */
const MAX_DRAIN_SEARCH = 16

/**
 * `room` for a source holding `value`: `value` less a margin of `ppm` parts per million, or less `floor` where that
 * is more, rounded down to a multiple of `unit`. A fixed margin could be inverted (part ÷ 0.99 gives the deposit
 * back); a drawn one, rounded to a coarse unit, leaves no low digits that echo it.
 * @throws RangeError for a `ppm` outside `MARGIN_PPM`, a `unit` below 1 or a negative `floor`
 */
export function roomOf(value: bigint, ppm: bigint, unit: bigint, floor = 0n): bigint {
	if (ppm < MARGIN_PPM.min || ppm > MARGIN_PPM.max) throw new RangeError("a margin is 1% to 5%")
	if (unit < 1n || floor < 0n) throw new RangeError("a margin's unit is at least 1 and its floor not negative")
	if (value <= 0n) return 0n
	const cut = (value * (PPM - ppm)) / PPM
	const most = value - floor
	const room = ((cut < most ? cut : most) / unit) * unit
	return room > 0n ? room : 0n
}

/**
 * One margin per key, drawn once from `draw` (uniform in [0, 1)) and kept for this object's life, so a plan made
 * again for the same sources, as a form re-renders and its submit re-plans, splits alike.
 */
export function margins(draw: () => number): (key: bigint) => bigint {
	const drawn = new Map<bigint, bigint>()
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

/**
 * The fewest sources to expose so that `among` pays `amount`: exposed ones pay up to their value, the rest up to their
 * room. On a tie, a set whose whole values fit in `amount` (each drains exactly, rather than leaving less change than
 * its margin), then the smallest exposed value, then the first found.
 */
function fewestExposed(sources: readonly Source[], among: readonly number[], amount: bigint): number[] {
	let best: { set: number[]; whole: boolean; value: bigint } | null = null
	for (let mask = 1; mask < 1 << among.length; mask++) {
		const set = among.filter((_, b) => (mask >> b) & 1)
		const value = total(set.map((i) => (sources[i] as Source).value))
		if (value + total(among.filter((i) => !set.includes(i)).map((i) => (sources[i] as Source).room)) < amount) continue
		const whole = value <= amount
		const better =
			best === null ||
			set.length < best.set.length ||
			(set.length === best.set.length && (whole !== best.whole ? whole : value < best.value))
		if (better) best = { set, whole, value }
	}
	if (best === null) throw new RangeError("no source set covers the amount")
	return best.set
}

/**
 * What each of `sources` pays of `amount`, in at most `maxParts` parts, so that no part takes more than its source's
 * room wherever that can be: the fewest sources whose room covers `amount`, sharing it evenly up to their room. Only
 * an amount past `undrainedMax` exposes parts, then the fewest, among the `maxParts` largest values: each drains its
 * source, or where whole values overshoot, takes more than its room; the rest share what is left up to their room.
 * 0 is no part.
 * @throws RangeError for an `amount` of 0 or less or past `drainedMax`, or an exposed part chosen among more than 16
 *   sources
 */
export function splitWithoutDraining(sources: readonly Source[], amount: bigint, maxParts = sources.length): bigint[] {
	if (amount <= 0n || amount > drainedMax(sources, maxParts)) throw new RangeError("the amount is outside what the sources move")
	const pays = sources.map(() => 0n)
	const share = (at: readonly number[], caps: readonly bigint[], part: bigint) => {
		for (const [j, p] of payEvenShares(caps, part).entries()) pays[at[j] as number] = p
	}
	const room = (i: number) => (sources[i] as Source).room
	const value = (i: number) => (sources[i] as Source).value
	const byRoom = ranked(sources, (s) => s.room).slice(0, maxParts)
	let k = 0
	for (let covered = 0n; k < byRoom.length && covered < amount; k++) covered += room(byRoom[k] as number)
	const roomy = byRoom.slice(0, k)
	if (total(roomy.map(room)) >= amount) {
		share(roomy, roomy.map(room), amount)
		return pays
	}
	const among = ranked(sources, (s) => s.value).slice(0, maxParts)
	if (among.length > MAX_DRAIN_SEARCH) throw new RangeError(`exposed parts are chosen among at most ${MAX_DRAIN_SEARCH} sources`)
	const exposed = fewestExposed(sources, among, amount)
	const rest = among.filter((i) => !exposed.includes(i))
	const whole = total(exposed.map(value))
	const restPays = amount > whole ? amount - whole : 0n
	share(rest, rest.map(room), restPays)
	share(exposed, exposed.map(value), amount - restPays)
	return pays
}
