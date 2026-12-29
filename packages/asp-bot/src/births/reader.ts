import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { MAX_SUBTREE_DEPTH } from "@pp/bridge-spec"
import type { Receipt } from "./check"
import { admit, combine, type Refused, type Tally } from "./combine"
import { judgeToken, type TokenTick } from "./judge"
import { absorb, type Candidate, emptyFacts, factCount, factsThrough, type Generation, paymentKey, type TokenFacts } from "./kept"
import { Limiter } from "./limit"
import { chainOrder } from "./order"
import { type BirthPin, type BirthSource, type PaymentWindow, sameBlock } from "./source"
import { fixed } from "../error-text"

export type { BirthPin, BirthSource, FoundBirth } from "./source"

/** How a tick's facts relate to the last committed ones: kept whole, kept up to the proven block, or none kept. */
export type Rescan = "none" | "rollback" | "full"

/**
 * `below`: the list is every admitted birth. `held`: births that are not final yet could enter ahead of a birth the
 * list would hold, so it waits. `full`: the list holds the first births in chain order, up to the cap.
 */
export type CapState = "below" | "held" | "full"

/** The most births one list holds: one tree's leaves. */
export const MAX_BIRTHS = 2 ** MAX_SUBTREE_DEPTH

/**
 * `births` counts the shields judged, kept ones the PXE no longer returned included, and `requests` the commitments
 * with a candidate payment; `fresh` the receipts read; `refused` the refusals judged, logged or not; `paidEvents` the
 * candidate payments known after the tick; `paidThrough` the last block whose payments every token's scan has read;
 * `cap` how the list stands to the cap; `syncMs` the PXE sync.
 */
export type BirthCounts = {
	births: number
	requests: number
	fresh: number
	pending: number
	unresolved: number
	refused: number
	contested: number
	paidEvents: number
	paidThrough: number
	rescan: Rescan
	cap: CapState
	syncMs: number
}

/** The counts of a bot that approves no token's births. */
export const NO_BIRTHS: BirthCounts = {
	births: 0,
	requests: 0,
	fresh: 0,
	pending: 0,
	unresolved: 0,
	refused: 0,
	contested: 0,
	paidEvents: 0,
	paidThrough: 0,
	rescan: "none",
	cap: "below",
	syncMs: 0,
}

/**
 * `leaves` is null while any judgment is pending or, at the cap, while one not final could enter ahead of a birth the
 * list would hold: posting then would drop a birth the rules admit. A full list posts whatever is pending after it.
 * It is also null while the payment windows are short of the pin, below the cap and at it.
 */
export type BirthScan = { leaves: bigint[] | null; counts: BirthCounts; error?: unknown }

/**
 * Distinct refusals logged before the reader stops logging them. Every tick presents every refusal it holds again,
 * so a set that forgot old ones would log them again on each tick.
 */
export const REFUSAL_LOG_LIMIT = 10_000

/** `refusalLogLimit` defaults to {@link REFUSAL_LOG_LIMIT}, `maxBirths` to {@link MAX_BIRTHS}. */
export type BirthReaderOptions = { readConcurrency?: number; now?: () => number; refusalLogLimit?: number; maxBirths?: number }

/** `prior`: a frontier existed and this tick does not build on it whole; `kept` counts the facts it keeps. */
type Base = { rescan: Rescan; prior: boolean; kept: number; proven: BirthPin | null; tokens: Map<string, TokenFacts> }

const tokenId = (token: AztecAddress) => token.toString().toLowerCase()

/**
 * The approved birth set, from the facts kept since the last pin plus what changed after it. A fact is kept only
 * once proven on the pin's chain, and every committed pin links to the next one or the kept facts are rolled
 * back, so each set equals a full scan at its pin. Kept facts live in memory: a restart scans in full.
 * Past `maxBirths` the set holds the first births in chain order, so a restart rebuilds the same one.
 * Logs carry a transaction hash and a reason, never an announced field.
 */
export class BirthReader {
	private readonly refusedSeen = new Set<string>()
	private refusalsUnlogged = false
	private gen: Generation | null = null
	private fullLogged = false
	private readonly readConcurrency: number
	private readonly now: () => number
	private readonly refusalLogLimit: number
	private readonly maxBirths: number

	/** `intake` is the registry's birth intake this reader serves, whose keys the source's PXE holds. */
	constructor(
		private readonly src: BirthSource,
		private readonly tokens: readonly AztecAddress[],
		private readonly intake: AztecAddress,
		private readonly log: (event: string, fields: Record<string, unknown>) => void,
		opts: BirthReaderOptions = {},
	) {
		this.readConcurrency = opts.readConcurrency ?? 8
		this.now = opts.now ?? (() => performance.now())
		this.refusalLogLimit = opts.refusalLogLimit ?? REFUSAL_LOG_LIMIT
		this.maxBirths = opts.maxBirths ?? MAX_BIRTHS
	}

	/** The last committed pin and the rollback point kept with it; null before the first commit. */
	get position(): { frontier: BirthPin; proven: BirthPin | null } | null {
		return this.gen && { frontier: this.gen.frontier, proven: this.gen.proven }
	}

	/**
	 * Approved leaves as of `pin`, unique. `proven` is the node's proven tip, unverified: kept as the rollback
	 * point only once proven in `pin`'s archive. Throws, keeping nothing, when a read that finds events fails,
	 * while the PXE is behind `pin`, and when `pin`'s block changed during the scan. A failed receipt read
	 * leaves its event pending: the tick keeps what it judged and returns no set, unless the set is full and the
	 * event comes after its cutoff. Each tick reads one window of payments past those read, and returns no set until
	 * the windows reach `pin`.
	 */
	async leaves(pin: BirthPin, proven?: BirthPin): Promise<BirthScan> {
		const started = this.now()
		const synced = await this.src.syncedBlock()
		const syncMs = Math.round(this.now() - started)
		if (synced < pin.number) throw fixed(new Error(`intake PXE at block ${synced}, behind the pinned block ${pin.number}`))
		const base = await this.base(pin)
		const from = this.tokens.reduce((n, t) => Math.min(n, (base.tokens.get(tokenId(t))?.paidThrough ?? 0) + 1), pin.number + 1)
		const ticks: TokenTick[] = []
		for (const token of this.tokens) ticks.push(await this.discover(token, base, pin))
		const judged = await this.judge(ticks, pin)
		const nextProven = await this.provenFor(pin, proven, base.proven)
		const now = await this.src.blockHash(pin.number)
		if (now.toLowerCase() !== pin.hash.toLowerCase()) throw fixed(new Error(`block ${pin.number} changed during the birth scan`))
		this.commit(pin, nextProven, base, ticks)
		const { tally } = judged
		const paidThrough = ticks.reduce((n, t) => Math.min(n, t.staged.paidThrough), pin.number)
		for (const r of tally.refused) this.refuse(r)
		const filled = this.fill(tally)
		// A window's end is never the list's end: a payment past it is judged with the rest before any list posts.
		const cap: CapState = filled.cap === "full" ? "held" : filled.cap
		const list = paidThrough < pin.number ? { leaves: null, cap, leftOut: 0 } : filled
		const counts: BirthCounts = {
			births: judged.births,
			requests: judged.requests,
			fresh: judged.fresh,
			pending: tally.pending,
			unresolved: tally.unresolved,
			refused: tally.refused.length,
			contested: tally.contested,
			paidEvents: this.paidEvents(),
			paidThrough,
			rescan: base.rescan,
			cap: list.cap,
			syncMs,
		}
		if (base.prior) this.log("birth_rescan", { from, pin: pin.number, kept: base.kept, ...counts })
		if (!list.leaves) return { leaves: null, counts, ...(tally.pending > 0 ? { error: judged.error } : {}) }
		if (list.leftOut > 0) this.full(list.leftOut)
		return { leaves: list.leaves, counts }
	}

	/**
	 * The set a tick may post. Below the cap, every admitted birth, unless a judgment is pending or births not final
	 * yet could take it past the cap. At the cap, the first `maxBirths` in chain order among the births before the
	 * lowest block anything not final could enter at, whatever is pending after them; until that many are, none.
	 */
	private fill(tally: Tally): { leaves: bigint[] | null; cap: CapState; leftOut: number } {
		const fits = tally.placed.size + tally.open.slots <= this.maxBirths
		if (fits) return { leaves: tally.pending > 0 ? null : [...tally.placed.keys()], cap: "below", leftOut: 0 }
		const order = [...tally.placed].map(([leaf, place]) => ({ leaf, ...place })).sort(chainOrder)
		const settled = order.filter((b) => b.block < tally.open.from)
		if (settled.length < this.maxBirths) return { leaves: null, cap: "held", leftOut: 0 }
		const kept = settled.slice(0, this.maxBirths)
		return { leaves: kept.map((b) => b.leaf), cap: "full", leftOut: order.length - kept.length }
	}

	/** Says once that births are left out. */
	private full(leftOut: number): void {
		if (this.fullLogged) return
		this.fullLogged = true
		this.log("births_full", { limit: this.maxBirths, leftOut })
	}

	/** The facts this tick builds on; each token's payments are read on from its `paidThrough`. */
	private async base(pin: BirthPin): Promise<Base> {
		const g = this.gen
		if (!g) return { rescan: "full", prior: false, kept: 0, proven: null, tokens: new Map() }
		if (await this.linked(g.frontier, pin)) return { rescan: "none", prior: false, kept: 0, proven: g.proven, tokens: g.tokens }
		const proven = g.proven
		if (proven && !sameBlock(proven, g.frontier) && (await this.linked(proven, pin))) {
			const tokens = new Map([...g.tokens].map(([k, f]) => [k, factsThrough(f, proven.number)]))
			const kept = [...tokens.values()].reduce((n, f) => n + factCount(f), 0)
			return { rescan: "rollback", prior: true, kept, proven, tokens }
		}
		return { rescan: "full", prior: true, kept: 0, proven: null, tokens: new Map() }
	}

	private async linked(block: BirthPin, pin: BirthPin): Promise<boolean> {
		return sameBlock(block, pin) || (block.number < pin.number && (await this.src.isAncestor(pin, block)))
	}

	/** Finds every event as of `pin`: one window of the payments after those read, the PXE's events all. */
	private async discover(token: AztecAddress, base: Base, pin: BirthPin): Promise<TokenTick> {
		const facts = base.tokens.get(tokenId(token)) ?? emptyFacts()
		const staged = emptyFacts()
		staged.paidThrough = facts.paidThrough
		const from = facts.paidThrough + 1
		if (from <= pin.number) stage(await this.src.payments(token, from, pin), from, pin, facts, staged)
		const births = await this.src.announcements(token, pin.number)
		return { token, facts, staged, births }
	}

	/** Judges every token's events, at most `readConcurrency` receipt reads at once, each transaction read once per token. */
	private async judge(ticks: TokenTick[], pin: BirthPin) {
		const limiter = new Limiter(this.readConcurrency)
		let fresh = 0
		const read = (t: TokenTick, txHash: string) => {
			fresh++
			return this.src.receipt(t.token, txHash, pin)
		}
		const views = await Promise.all(
			ticks.map((t) => {
				const receipts = new Map<string, Promise<Receipt>>()
				const receipt = (txHash: string) => {
					const key = txHash.toLowerCase()
					const r = receipts.get(key) ?? limiter.run(() => read(t, txHash))
					receipts.set(key, r)
					return r
				}
				const label = (ephX: bigint) => limiter.run(() => this.src.requestLabel(t.token, ephX))
				return judgeToken({ intake: this.intake, pin, receipt, label }, t)
			}),
		)
		const tally = sum(views.map((v) => combine(v.shields, v.requests)))
		return {
			tally,
			fresh,
			births: views.reduce((n, v) => n + v.shields.length, 0),
			requests: views.reduce((n, v) => n + v.requests.length, 0),
			error: limiter.failure?.error ?? tally.error,
		}
	}

	/** The rollback point to keep: the node's proven tip once proven in `pin`'s archive, else the base's. */
	private async provenFor(pin: BirthPin, candidate: BirthPin | undefined, kept: BirthPin | null): Promise<BirthPin | null> {
		if (!candidate || candidate.number > pin.number || (kept && sameBlock(candidate, kept))) return kept
		if (sameBlock(candidate, pin)) return candidate
		if (candidate.number === pin.number) return kept
		try {
			return (await this.src.isAncestor(pin, candidate)) ? candidate : kept
		} catch {
			// An unproven candidate only costs a deeper rescan later; the kept point is already proven on this chain.
			return kept
		}
	}

	/** Called only once the end check passed: the base becomes the generation, with this tick's facts added. */
	private commit(pin: BirthPin, proven: BirthPin | null, base: Base, ticks: TokenTick[]): void {
		for (const t of ticks) {
			absorb(t.facts, t.staged)
			base.tokens.set(tokenId(t.token), t.facts)
		}
		this.gen = { frontier: pin, proven, tokens: base.tokens }
	}

	private paidEvents(): number {
		let n = 0
		for (const f of this.gen?.tokens.values() ?? []) for (const txs of f.paidIn.values()) n += txs.size
		return n
	}

	/** Logs each refusal once, up to the limit; past it, one `refusals_unlogged` line, and the births stay refused. */
	private refuse(r: Refused): void {
		const key = `${r.event}:${r.txHash}:${r.reason}`
		if (this.refusedSeen.has(key)) return
		if (this.refusedSeen.size >= this.refusalLogLimit) {
			if (!this.refusalsUnlogged) this.log("refusals_unlogged", { limit: this.refusalLogLimit })
			this.refusalsUnlogged = true
			return
		}
		this.refusedSeen.add(key)
		this.log(r.event, { txHash: r.txHash, reason: r.reason })
	}
}

/**
 * Stages `window`'s candidates and its end. Throws, in fixed words, at a window that ends at no whole block of
 * `[from, pin]`, and at a payment outside `[from, through]` or at no whole block.
 */
function stage(window: PaymentWindow, from: number, pin: BirthPin, facts: TokenFacts, staged: TokenFacts): void {
	const { through } = window
	if (!Number.isSafeInteger(through) || through < from || through > pin.number) {
		throw fixed(new Error(`payment query for blocks ${from} to ${pin.number} ended outside them`))
	}
	for (const p of window.payments) {
		if (!Number.isSafeInteger(p.block))
			throw fixed(new Error(`payment query for blocks ${from} to ${through} placed a payment at no block`))
		// The page for a block is read once, so one that contradicts itself or a kept verdict fails the tick. A candidate
		// kept without a verdict may carry a block an earlier page misreported, which a later page may correct; refusing
		// that would fail every tick from then on.
		const txs = staged.paidIn.get(p.commitment) ?? new Map<string, Candidate>()
		const block = txs.get(p.txHash)?.block ?? p.block
		const proven = facts.payments.has(paymentKey(p.commitment, p.txHash))
		if (p.block < from || p.block > through || block !== p.block || proven) {
			throw fixed(new Error(`payment query for blocks ${from} to ${through} placed tx ${p.txHash} in block ${p.block}`))
		}
		staged.paidIn.set(p.commitment, txs.set(p.txHash, { block: p.block, ephX: p.ephX }))
	}
	staged.paidThrough = through
}

/** The tokens' tallies as one: each leaf at its earliest place, every refusal kept. */
export function sum(tallies: Tally[]): Tally {
	const open = { from: Number.POSITIVE_INFINITY, slots: 0 }
	const total: Tally = { placed: new Map(), open, refused: [], pending: 0, unresolved: 0, contested: 0 }
	for (const t of tallies) {
		for (const [leaf, place] of t.placed) admit(total.placed, leaf, place)
		open.from = Math.min(open.from, t.open.from)
		open.slots += t.open.slots
		// One push per refusal: they grow with the kept history, and a spread as arguments has an engine limit.
		for (const r of t.refused) total.refused.push(r)
		total.pending += t.pending
		total.unresolved += t.unresolved
		total.contested += t.contested
		total.error ??= t.error
	}
	return total
}
