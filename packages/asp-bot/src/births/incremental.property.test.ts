import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { propertyParams } from "../../../../vitest.base"
import { BirthReader, type BirthScan } from "./reader"
import type { BirthPin, PaymentWindow } from "./source"
import { Chain, type Mode, ModelSource, pinOf, referenceView } from "./test-utils/chain"
import { buildTx, conflictLeaves, INTAKE, paidCount, TOKENS, type TxSpec } from "./test-utils/events"
import { referenceLeaves } from "./test-utils/reference"

// Mostly one token and small pools, so payments and shields meet and build conflict groups.
const token = fc.constantFrom(0, 0, 0, 1)
const flaw = <T extends string>(...rare: T[]) => fc.constantFrom<"none" | T>("none", "none", "none", "none", ...rare)
const txSpec: fc.Arbitrary<TxSpec> = fc.oneof(
	fc.record({
		kind: fc.constant("shield" as const),
		token,
		secrets: fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 1, maxLength: 2 }),
		flaw: flaw("label", "debit", "nullifier", "reverted"),
	}),
	fc.record({
		kind: fc.constant("pay" as const),
		token,
		payments: fc.array(fc.record({ commitment: fc.integer({ min: 0, max: 2 }), eph: fc.integer({ min: 0, max: 3 }) }), {
			minLength: 1,
			maxLength: 2,
		}),
		flaw: flaw("completion", "ephemeral", "foreign", "reverted"),
	}),
)

/**
 * `proven` picks the node's proven tip: below the pin on its chain, a block of another fork, or above the pin.
 * `rate` is each discovery read's chance of a fault, `receipts` each receipt read's. `mid` changes the chain at
 * one call of the tick, for good or, when `transient`, until three calls later.
 */
const tick = fc.record({
	kind: fc.constant("tick" as const),
	lag: fc.integer({ min: 0, max: 2 }),
	proven: fc.oneof(
		{ weight: 1, arbitrary: fc.constant({ at: "none" as const }) },
		{ weight: 4, arbitrary: fc.record({ at: fc.constant("below" as const), depth: fc.integer({ min: 0, max: 6 }) }) },
		{ weight: 3, arbitrary: fc.record({ at: fc.constant("fork" as const), index: fc.nat() }) },
		{ weight: 1, arbitrary: fc.constant({ at: "above" as const }) },
	),
	rate: fc.constantFrom(0, 0, 0, 0.05, 0.2),
	receipts: fc.constantFrom(0, 0, 0.1, 0.3),
	mid: fc.option(fc.record({ call: fc.integer({ min: 1, max: 20 }), depth: fc.integer({ min: 1, max: 3 }), transient: fc.boolean() }), {
		nil: undefined,
		freq: 4,
	}),
})

type Tick = typeof tick extends fc.Arbitrary<infer T> ? T : never

const step = fc.oneof(
	{ weight: 6, arbitrary: fc.record({ kind: fc.constant("mine" as const), txs: fc.array(txSpec, { minLength: 1, maxLength: 3 }) }) },
	// A valid payment alone in its block: the shape that conflicts with a later payment of its commitment or label.
	{
		weight: 3,
		arbitrary: fc.record({ commitment: fc.integer({ min: 0, max: 1 }), eph: fc.integer({ min: 0, max: 1 }) }).map((p) => ({
			kind: "mine" as const,
			txs: [{ kind: "pay" as const, token: 0, payments: [p], flaw: "none" as const }],
		})),
	},
	{
		weight: 1,
		arbitrary: fc.record({ kind: fc.constant("reorg" as const), depth: fc.integer({ min: 1, max: 4 }), reinclude: fc.boolean() }),
	},
	{ weight: 2, arbitrary: fc.constant({ kind: "back" as const }) },
	{ weight: 1, arbitrary: fc.constant({ kind: "restart" as const }) },
	{ weight: 6, arbitrary: tick },
)

const history = fc.record({
	steps: fc.array(step, { minLength: 6, maxLength: 24 }),
	seed: fc.integer(),
	readConcurrency: fc.integer({ min: 1, max: 8 }),
	// The most payments a node answers in one window.
	window: fc.constantFrom(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, 1, 2),
})

type History = typeof history extends fc.Arbitrary<infer T> ? T : never

const sorted = (xs: bigint[]) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

function prng(seed: number): () => number {
	let s = seed >>> 0
	return () => {
		s = (s + 0x6d2b79f5) >>> 0
		let t = s
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
	}
}

function reorg(chain: Chain, depth: number, reinclude: number): void {
	const dropped = chain.prune(Math.min(depth, chain.tip.number))
	chain.mine(dropped.slice(0, reinclude))
}

const STATS = { sets: 0, leaves: 0, failed: 0, pending: 0, rollback: 0, full: 0, extra: 0, contested: 0, capped: 0, held: 0 }
type Stats = typeof STATS

/**
 * Replays one history against a reader, checking every tick against the full scan at its pin; with `cap`, against
 * the scan's first `cap` births in chain order.
 */
class Run {
	readonly chain: Chain
	readonly src: ModelSource
	reader: BirthReader
	/** The last set returned, while every tick since then built on its frontier whole. */
	private last: bigint[] | null = null
	readonly stats: Stats = { ...STATS }

	constructor(
		private readonly mode: Mode,
		private readonly h: History,
		private readonly cap?: number,
		random = prng(h.seed),
	) {
		// The contract's nullifiers allow one standing payment per commitment and per E.x; past the cap, a later one
		// that the model alone allows would refuse a request already in the list.
		this.chain = new Chain(cap !== undefined)
		this.src = new ModelSource(this.chain, mode, random, h.window)
		this.reader = this.newReader()
	}

	private newReader(): BirthReader {
		const maxBirths = this.cap === undefined ? {} : { maxBirths: this.cap }
		return new BirthReader(this.src, TOKENS, INTAKE, () => {}, { readConcurrency: this.h.readConcurrency, ...maxBirths })
	}

	async step(s: History["steps"][number]): Promise<void> {
		if (s.kind === "mine") this.chain.mine(await Promise.all(s.txs.map(buildTx)))
		else if (s.kind === "reorg") reorg(this.chain, s.depth, s.reinclude ? 2 : 0)
		else if (s.kind === "back") this.chain.back()
		else if (s.kind === "restart") {
			this.src.restart()
			this.reader = this.newReader()
			this.last = null
		} else await this.tick(s)
	}

	private provenFor(t: Tick, pin: BirthPin): BirthPin | undefined {
		const top = this.chain.known(pin)
		if (t.proven.at === "none" || !top) return undefined
		if (t.proven.at === "below") {
			const b = this.chain.ancestor(top, Math.max(0, pin.number - t.proven.depth))
			return b && pinOf(b)
		}
		if (t.proven.at === "fork") {
			// A block of another fork at or below the pin's height: the node's two tips need not share a chain.
			const off = this.chain.all.filter((b) => b.number <= pin.number && this.chain.ancestor(top, b.number) !== b)
			const b = off[t.proven.index % Math.max(1, off.length)]
			return b && pinOf(b)
		}
		return { number: pin.number + 1, hash: this.chain.canonical(pin.number + 1)?.hash ?? "0xfeed" }
	}

	private actions(t: Tick): Map<number, () => void> {
		const actions = new Map<number, () => void>()
		const mid = t.mid
		if (!mid) return actions
		actions.set(mid.call, () => reorg(this.chain, mid.depth, 1))
		if (mid.transient && this.mode === "inconsistent") actions.set(mid.call + 3, () => this.chain.back())
		return actions
	}

	/** Whether the tick returned a set. */
	async tick(t: Tick): Promise<boolean> {
		const top = this.chain.canonical(Math.max(0, this.chain.tip.number - t.lag))
		if (!top) return true
		const pin = pinOf(top)
		const clean = t.rate === 0 && t.receipts === 0 && !t.mid
		this.src.tick(t.rate, t.receipts, this.actions(t))
		const before = this.reader.position
		let scan: BirthScan
		try {
			scan = await this.reader.leaves(pin, this.provenFor(t, pin))
		} catch (e) {
			expect(clean, `a clean tick never fails: ${e}`).toBe(false)
			expect(this.reader.position, "a failed tick keeps the frontier and the proven block").toEqual(before)
			this.stats.failed++
			return false
		}
		this.committed(pin, scan, !!t.mid)
		if (scan.leaves) await this.check(t, pin, scan.leaves, scan.counts, clean)
		return scan.leaves !== null
	}

	private committed(pin: BirthPin, scan: BirthScan, moved: boolean): void {
		const position = this.reader.position
		expect(position?.frontier).toEqual(pin)
		const g = position?.proven
		const top = this.chain.all.find((b) => b.hash === pin.hash)
		if (g && top) expect(this.chain.ancestor(top, g.number)?.hash, "the proven block is on the pin's chain").toBe(g.hash)
		if (scan.counts.rescan !== "none") this.last = null
		if (scan.counts.rescan === "rollback") this.stats.rollback++
		if (scan.counts.rescan === "full") this.stats.full++
		if (scan.leaves) {
			// A full list posts whatever is pending after its cutoff.
			if (scan.counts.cap !== "full") expect(scan.counts.pending).toBe(0)
			return
		}
		if (scan.counts.cap === "held") this.stats.held++
		const behind = scan.counts.paidThrough < pin.number
		const held = scan.counts.pending > 0 || scan.counts.cap === "held" || behind
		expect(held, "no set only while a judgment is pending, a full list is held or the windows are short of the pin").toBe(true)
		expect(this.src.fired.length > 0 || moved || behind, "no set needs a fault or a window short of the pin").toBe(true)
		this.stats.pending++
	}

	private async check(t: Tick, pin: BirthPin, leaves: bigint[], counts: BirthScan["counts"], clean: boolean): Promise<void> {
		const top = this.chain.all.find((b) => b.hash === pin.hash)
		if (!top) throw new Error("model: the pin is not a block")
		this.stats.sets++
		this.stats.leaves += leaves.length
		if (counts.cap === "full") this.stats.capped++
		const ref = sorted(await referenceLeaves(referenceView(this.chain, top), TOKENS, INTAKE, pin, this.cap))
		const got = sorted(leaves)
		const groups = conflictLeaves(this.chain, top)
		if (this.mode === "throwing" || clean) expect(got, "the set equals a full scan at the pin").toEqual(ref)
		this.extras(
			t,
			got.filter((l) => !ref.includes(l)),
			groups,
			counts,
		)
		if (clean) {
			expect([counts.unresolved, counts.contested]).toEqual([0, 0])
			expect(counts.paidEvents).toBe(paidCount(this.chain, top))
		}
		for (const l of this.last ?? []) {
			if (ref.includes(l) && !groups.has(l)) expect(got, "a fault never removes a kept leaf").toContain(l)
		}
		this.last = got
	}

	private extras(t: Tick, extra: bigint[], groups: Set<bigint>, counts: BirthScan["counts"]): void {
		// An omitted event that was never judged is invisible to the reader, so it cannot count it; at the cap, a later
		// birth takes its place until it is found, as it does, by the known limit, while the PXE places an older birth
		// high and no read that tick answers its receipt.
		const hidden = this.src.fired.includes("omit") || (t.mid?.transient ?? false)
		const unseen = this.cap !== undefined && (hidden || this.src.misplacedUnread)
		for (const l of extra) expect(groups.has(l) || unseen, "an extra leaf only in a conflict group").toBe(true)
		if (counts.contested > 0) this.stats.contested++
		if (extra.length === 0) return
		this.stats.extra++
		if (!hidden && !unseen) expect(counts.contested, "an extra leaf shows as contested").toBeGreaterThan(0)
	}
}

async function replay(mode: Mode, h: History, seen: Stats, cap?: number): Promise<void> {
	const run = new Run(mode, h, cap)
	for (const s of h.steps) await run.step(s)
	// Clean ticks until the payment windows reach the tip; each reads at least one more block.
	const clean = { kind: "tick", lag: 0, proven: { at: "none" }, rate: 0, receipts: 0, mid: undefined } as const
	let ticks = 0
	while (!(await run.tick(clean))) expect(++ticks, "clean ticks reach a set").toBeLessThanOrEqual(run.chain.tip.number)
	for (const k of Object.keys(seen) as (keyof Stats)[]) seen[k] += run.stats[k]
}

describe("the incremental birth scan", () => {
	it("keeps nothing from a tick whose pin is replaced after the node's reads and before the PXE's", async () => {
		const chain = new Chain()
		const src = new ModelSource(chain, "throwing", () => 1)
		const reader = new BirthReader(src, TOKENS, INTAKE, () => {})
		chain.mine([await buildTx({ kind: "shield", token: 1, secrets: [0], flaw: "none" })])
		src.tick(0, 0, new Map())
		const first = pinOf(chain.tip)
		expect((await reader.leaves(first)).leaves).toHaveLength(1)
		chain.mine([await buildTx({ kind: "shield", token: 1, secrets: [1], flaw: "none" })])
		const second = pinOf(chain.tip)
		// Calls: sync, link, then payments and shields per token; the second token's shields are call 6.
		src.tick(0, 0, new Map([[6, () => reorg(chain, 1, 0)]]))
		await expect(reader.leaves(second)).rejects.toThrow(`block ${second.number} changed during the birth scan`)
		expect(reader.position?.frontier).toEqual(first)
	})

	/** A node whose payment page can add every earlier payment again as the pin's, or place each payment in block 2. */
	class Paging extends ModelSource {
		page: "honest" | "again" | "misplace" = "honest"
		async payments(token: AztecAddress, fromBlock: number, pin: BirthPin): Promise<PaymentWindow> {
			const window = await super.payments(token, fromBlock, pin)
			if (this.page === "misplace") return { ...window, payments: window.payments.map((p) => ({ ...p, block: 2 })) }
			if (this.page === "honest") return window
			const earlier = (await super.payments(token, 1, pin)).payments.filter((p) => p.block < fromBlock)
			return { ...window, payments: [...window.payments, ...earlier.map((p) => ({ ...p, block: pin.number }))] }
		}
	}
	const payment = () => buildTx({ kind: "pay", token: 0, payments: [{ commitment: 0, eph: 0 }], flaw: "none" })
	async function matchesReference(reader: BirthReader, chain: Chain, proven: BirthPin): Promise<BirthScan> {
		const pin = pinOf(chain.tip)
		const scan = await reader.leaves(pin, proven)
		expect(sorted(scan.leaves ?? [])).toEqual(sorted(await referenceLeaves(referenceView(chain, chain.tip), TOKENS, INTAKE, pin)))
		return scan
	}

	it("fails a tick whose payment page re-reports a kept payment in a later block, so a rollback keeps the payment", async () => {
		const chain = new Chain()
		const src = new Paging(chain, "throwing", () => 1)
		const reader = new BirthReader(src, TOKENS, INTAKE, () => {})
		chain.mine([await payment()])
		src.tick(0, 0, new Map())
		const proven = pinOf(chain.tip)
		expect((await matchesReference(reader, chain, proven)).leaves).toHaveLength(1)
		chain.mine([])
		await matchesReference(reader, chain, proven)
		chain.mine([])
		src.page = "again"
		await expect(reader.leaves(pinOf(chain.tip), proven)).rejects.toThrow("payment query")
		src.page = "honest"
		// Replacing the blocks above the proven one rolls back to it, and the payment it holds must survive.
		reorg(chain, 2, 0)
		expect((await matchesReference(reader, chain, proven)).counts.rescan).toBe("rollback")
	})

	it("takes an honest page that moves a candidate kept without a verdict, after a reorg re-includes it higher", async () => {
		const chain = new Chain()
		const src = new Paging(chain, "throwing", () => 1)
		const reader = new BirthReader(src, TOKENS, INTAKE, () => {})
		chain.mine([])
		chain.mine([])
		chain.mine([])
		const proven = pinOf(chain.tip)
		const paid = await payment()
		chain.mine([paid])
		chain.mine([])
		src.tick(0, 0, new Map())
		src.page = "misplace"
		expect((await reader.leaves(pinOf(chain.tip), proven)).counts.unresolved).toBe(1)
		src.page = "honest"
		chain.prune(2)
		chain.mine([])
		chain.mine([paid])
		expect((await matchesReference(reader, chain, proven)).counts.rescan).toBe("rollback")
	})

	it("keeps no verdict from a tick whose pin is replaced after its receipts are read", async () => {
		const chain = new Chain()
		const src = new ModelSource(chain, "throwing", () => 1)
		const reader = new BirthReader(src, TOKENS, INTAKE, () => {})
		chain.mine([await buildTx({ kind: "shield", token: 1, secrets: [0], flaw: "none" })])
		src.tick(0, 0, new Map())
		const first = pinOf(chain.tip)
		await reader.leaves(first)
		chain.mine([await buildTx({ kind: "shield", token: 1, secrets: [1], flaw: "none" })])
		const second = pinOf(chain.tip)
		// Calls: sync, link, two reads per token, the new shield's receipt (7), then the end check (8).
		src.tick(0, 0, new Map([[8, () => reorg(chain, 1, 0)]]))
		await expect(reader.leaves(second)).rejects.toThrow(`block ${second.number} changed during the birth scan`)
		// The next pin links to the first, so a verdict that leaked into the kept facts would stand here.
		const third = pinOf(chain.tip)
		src.tick(0, 0, new Map())
		const { leaves } = await reader.leaves(third)
		const ref = await referenceLeaves(referenceView(chain, chain.tip), TOKENS, INTAKE, third)
		expect(sorted(leaves ?? [])).toEqual(sorted(ref))
		expect(ref).toHaveLength(1)
	})

	// Calls in order: sync, then per token its payments and its shields (with a draw for the fault's kind, or for the
	// event a distortion picks), then each receipt one at a time, then the end check. Every other draw is no fault.
	it("at the cap, lets a later birth stand in while the PXE places an older one high and its receipt read fails", async () => {
		const draws = new Map([
			[3, 0.1], // token 0's shields fault...
			[4, 0.7], // ...with `late`, which places S0 in the pin's block
			[8, 0.1], // S0's receipt faults...
			[9, 0.25], // ...with `above`
		])
		let n = 0
		const random = () => draws.get(++n) ?? 0.99
		const run = new Run("inconsistent", { steps: [], seed: 0, readConcurrency: 1, window: Number.POSITIVE_INFINITY }, 3, random)
		for (const secret of [0, 1, 2, 3])
			await run.step({ kind: "mine", txs: [{ kind: "shield", token: 0, secrets: [secret], flaw: "none" }] })
		await run.step({ kind: "mine", txs: [] })
		await run.step({ kind: "tick", lag: 0, proven: { at: "none" }, rate: 0.2, receipts: 0.3, mid: undefined })
		expect(run.src.fired).toEqual(["late", "above"])
		expect(run.stats.capped).toBe(1)
	})

	// Fails if a judgment not final counts from the finder's block alone: the later birth would post as an extra leaf.
	it("at the cap, holds the list while the PXE places an older birth high and its receipt answers truly", async () => {
		const draws = new Map([
			[3, 0.1],
			[4, 0.7],
		])
		let n = 0
		const random = () => draws.get(++n) ?? 0.99
		const run = new Run("inconsistent", { steps: [], seed: 0, readConcurrency: 1, window: Number.POSITIVE_INFINITY }, 3, random)
		for (const secret of [0, 1, 2, 3])
			await run.step({ kind: "mine", txs: [{ kind: "shield", token: 0, secrets: [secret], flaw: "none" }] })
		await run.step({ kind: "mine", txs: [] })
		await run.step({ kind: "tick", lag: 0, proven: { at: "none" }, rate: 0.2, receipts: 0.3, mid: undefined })
		expect(run.src.fired).toEqual(["late"])
		expect([run.stats.capped, run.stats.held]).toEqual([0, 1])
	})

	const throwing = "returns the full scan's set at every tick that returns one, under reorgs and failed reads"
	const pt = propertyParams(import.meta.url, throwing, 250, 20_000)
	it(
		throwing,
		async () => {
			const seen = { ...STATS }
			await fc.assert(
				fc.asyncProperty(history, (h) => replay("throwing", h, seen)),
				pt.fc,
			)
			process.stderr.write(`throwing ${JSON.stringify(seen)}\n`)
			expect(seen.extra).toBe(0)
			expect(Math.min(seen.failed, seen.pending, seen.rollback, seen.full), JSON.stringify(seen)).toBeGreaterThan(0)
		},
		pt.testTimeout,
	)

	const inconsistent =
		"under answers that disagree, adds a leaf only inside a conflict group, removes none it kept, and converges once clean ticks reach the pin"
	const pi = propertyParams(import.meta.url, inconsistent, 250, 20_000)
	it(
		inconsistent,
		async () => {
			const seen = { ...STATS }
			await fc.assert(
				fc.asyncProperty(history, (h) => replay("inconsistent", h, seen)),
				pi.fc,
			)
			process.stderr.write(`inconsistent ${JSON.stringify(seen)}\n`)
			expect(Math.min(seen.failed, seen.pending, seen.rollback, seen.extra, seen.contested), JSON.stringify(seen)).toBeGreaterThan(0)
		},
		pi.testTimeout,
	)

	const capped =
		"at a cap of 3, returns the full scan's first births in chain order and never drops one it posted, under reorgs and faults"
	const pc = propertyParams(import.meta.url, capped, 250, 20_000)
	it(
		capped,
		async () => {
			const seen = { ...STATS }
			await fc.assert(
				fc.asyncProperty(history, fc.constantFrom<Mode>("throwing", "inconsistent"), (h, mode) => replay(mode, h, seen, 3)),
				pc.fc,
			)
			process.stderr.write(`capped ${JSON.stringify(seen)}\n`)
			expect(Math.min(seen.failed, seen.rollback, seen.full, seen.capped, seen.held), JSON.stringify(seen)).toBeGreaterThan(0)
		},
		pc.testTimeout,
	)
})
