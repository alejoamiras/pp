import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { propertyParams } from "../../../../vitest.base"
import type { RequestPaid } from "./check"
import { BirthReader, type BirthScan } from "./reader"
import type { BirthPin } from "./source"
import { Chain, type Mode, ModelSource, pinOf, referenceView } from "./test-utils/chain"
import { buildTx, conflictLeaves, INTAKE, paidCount, TOKENS, type TxSpec } from "./test-utils/events"
import { referenceLeaves } from "./test-utils/reference"

// Mostly one token and small pools, so openings, payments and shields meet and build conflict groups.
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
		kind: fc.constant("open" as const),
		token,
		secret: fc.integer({ min: 0, max: 3 }),
		commitment: fc.integer({ min: 0, max: 2 }),
		flaw: flaw("zero_secret", "zero_key", "out_of_range", "validity", "reverted"),
	}),
	fc.record({
		kind: fc.constant("pay" as const),
		token,
		commitments: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 2 }),
		flaw: flaw("completion", "reverted"),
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
	// A valid opening and its payment in one block: the shape that conflicts with a later payment or opening.
	{
		weight: 3,
		arbitrary: fc
			.record({ secret: fc.integer({ min: 0, max: 3 }), commitment: fc.integer({ min: 0, max: 1 }) })
			.map(({ secret, commitment }) => ({
				kind: "mine" as const,
				txs: [
					{ kind: "open" as const, token: 0, secret, commitment, flaw: "none" as const },
					{ kind: "pay" as const, token: 0, commitments: [commitment], flaw: "none" as const },
				],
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

const STATS = { sets: 0, leaves: 0, failed: 0, pending: 0, rollback: 0, full: 0, extra: 0, contested: 0 }
type Stats = typeof STATS

/** Replays one history against a reader, checking every tick against the full scan at its pin. */
class Run {
	readonly chain = new Chain()
	readonly src: ModelSource
	reader: BirthReader
	/** The last set returned, while every tick since then built on its frontier whole. */
	private last: bigint[] | null = null
	readonly stats: Stats = { ...STATS }

	constructor(
		private readonly mode: Mode,
		private readonly h: History,
	) {
		this.src = new ModelSource(this.chain, mode, prng(h.seed))
		this.reader = this.newReader()
	}

	private newReader(): BirthReader {
		return new BirthReader(this.src, TOKENS, INTAKE, () => {}, { readConcurrency: this.h.readConcurrency })
	}

	async step(s: History["steps"][number]): Promise<void> {
		if (s.kind === "mine") this.chain.mine(await Promise.all(s.txs.map(buildTx)))
		else if (s.kind === "reorg") reorg(this.chain, s.depth, s.reinclude ? 2 : 0)
		else if (s.kind === "back") this.chain.back()
		else if (s.kind === "restart") {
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

	async tick(t: Tick): Promise<void> {
		const top = this.chain.canonical(Math.max(0, this.chain.tip.number - t.lag))
		if (!top) return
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
			return
		}
		this.committed(pin, scan, !!t.mid)
		if (scan.leaves) await this.check(t, pin, scan.leaves, scan.counts, clean)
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
			expect(scan.counts.pending).toBe(0)
			return
		}
		expect(scan.counts.pending, "no set only while a judgment is pending").toBeGreaterThan(0)
		expect(this.src.fired.length > 0 || moved, "pending needs a failed read").toBe(true)
		this.stats.pending++
	}

	private async check(t: Tick, pin: BirthPin, leaves: bigint[], counts: BirthScan["counts"], clean: boolean): Promise<void> {
		const top = this.chain.all.find((b) => b.hash === pin.hash)
		if (!top) throw new Error("model: the pin is not a block")
		this.stats.sets++
		this.stats.leaves += leaves.length
		const ref = sorted(await referenceLeaves(referenceView(this.chain, top), TOKENS, INTAKE, pin))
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
		for (const l of extra) expect(groups.has(l), "an extra leaf only in a conflict group").toBe(true)
		if (counts.contested > 0) this.stats.contested++
		if (extra.length === 0) return
		this.stats.extra++
		// An omitted event that was never judged is invisible to the reader, so it cannot count it.
		const hidden = this.src.fired.includes("omit") || (t.mid?.transient ?? false)
		if (!hidden) expect(counts.contested, "an extra leaf shows as contested").toBeGreaterThan(0)
	}
}

async function replay(mode: Mode, h: History, seen: Stats): Promise<void> {
	const run = new Run(mode, h)
	for (const s of h.steps) await run.step(s)
	await run.tick({ kind: "tick", lag: 0, proven: { at: "none" }, rate: 0, receipts: 0, mid: undefined })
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
		// Calls: sync, link, then payments, shields and requests per token; the second token's shields are call 7.
		src.tick(0, 0, new Map([[7, () => reorg(chain, 1, 0)]]))
		await expect(reader.leaves(second)).rejects.toThrow(`block ${second.number} changed during the birth scan`)
		expect(reader.position?.frontier).toEqual(first)
	})

	/** A node whose payment page can add every earlier payment again as the pin's, or place each payment in block 2. */
	class Paging extends ModelSource {
		page: "honest" | "again" | "misplace" = "honest"
		async payments(token: AztecAddress, fromBlock: number, pin: BirthPin): Promise<RequestPaid[]> {
			const found = await super.payments(token, fromBlock, pin)
			if (this.page === "misplace") return found.map((p) => ({ ...p, block: 2 }))
			if (this.page === "honest") return found
			const earlier = (await super.payments(token, 1, pin)).filter((p) => p.block < fromBlock)
			return [...found, ...earlier.map((p) => ({ ...p, block: pin.number }))]
		}
	}
	const opening = () => buildTx({ kind: "open", token: 0, secret: 0, commitment: 0, flaw: "none" })
	const payment = () => buildTx({ kind: "pay", token: 0, commitments: [0], flaw: "none" })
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
		chain.mine([await opening(), await payment()])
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
		chain.mine([await opening()])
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
		// Calls: sync, link, three reads per token, the new shield's receipt (9), then the end check (10).
		src.tick(0, 0, new Map([[10, () => reorg(chain, 1, 0)]]))
		await expect(reader.leaves(second)).rejects.toThrow(`block ${second.number} changed during the birth scan`)
		// The next pin links to the first, so a verdict that leaked into the kept facts would stand here.
		const third = pinOf(chain.tip)
		src.tick(0, 0, new Map())
		const { leaves } = await reader.leaves(third)
		const ref = await referenceLeaves(referenceView(chain, chain.tip), TOKENS, INTAKE, third)
		expect(sorted(leaves ?? [])).toEqual(sorted(ref))
		expect(ref).toHaveLength(1)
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
		"under answers that disagree, adds a leaf only inside a conflict group, removes none it kept, and converges at the next clean tick"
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
})
