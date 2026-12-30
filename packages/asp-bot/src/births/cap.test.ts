import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import { birthId, birthLabel, siloedBirthNullifier, siloedRequestCompletion, siloedRequestEphemeralNullifier } from "@pp/bridge-spec/birth"
import { describe, expect, it } from "vitest"
import type { RootRecord } from "@pp/label-paths"
import { type Ports, Poster } from "../loop"
import { RecordSigner, type SignedRecord } from "../record-signer"
import { SnapshotBook } from "../server"
import type { BirthAnnouncement, PaidLog, Receipt, RequestPaid } from "./check"
import { type BirthPin, type BirthSource, BirthReader } from "./reader"
import { EMPTY_RECORD, recordAfter } from "../../test/fake-registry"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
// Wide values: a short one would turn up by chance inside the hashes the leak check searches.
const owner = AztecAddress.fromBigIntUnsafe(0x1f2e3d4c5b6a79881726354453627180a9b8c7d6e5f40312233445566778899an)
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const payer = AztecAddress.fromBigIntUnsafe(0x2f3e4d5c6b7a8998a7b6c5d4e3f201122334455667788990aabbccddeeff0011n)
const PIN: BirthPin = { number: 10, hash: "0x0a" }
const AMOUNT = 1_000n
const hashOf = (block: number) => `0x${block.toString(16).padStart(2, "0")}`
const labelOf = (ephX: bigint) => ephX ^ 0x1abe1n

/**
 * One shield transaction: its announcements and the receipt that proves them, at `block`, `txIndex` in it. `found`,
 * when set, is the block the PXE reports in place of the receipt's.
 */
type Shield = { txHash: string; events: BirthAnnouncement[]; receipt: Receipt; leaves: bigint[]; found?: number }

async function shield(txHash: string, block: number, txIndex: number, secrets: bigint[]): Promise<Shield> {
	const events = secrets.map((secret) => ({
		label: birthLabel({ token, owner, amount: AMOUNT, birthSecret: secret }),
		secret,
		owner,
		amount: AMOUNT,
	}))
	const nullifiers = await Promise.all(secrets.map((s) => siloedBirthNullifier({ token, owner, birthSecret: s })))
	const receipt: Receipt = {
		success: true,
		consistent: true,
		block,
		blockHash: hashOf(block),
		txIndex,
		nullifiers: [0x1n, ...nullifiers],
		paid: [],
		debits: events.map((e) => ({ birthId: birthId({ label: e.label, birthSecret: e.secret }), owner, amount: AMOUNT })),
		anchored: "ok",
	}
	return { txHash, events, receipt, leaves: events.map((e) => aspLeaf(e.label)) }
}

/** A payment of request `n`'s commitment in tx `txHash`, at `block`. */
async function payment(n: bigint, txHash: string, block: number) {
	const [commitment, ephX] = [0xc0c0n, 0xe9e9n].map((tag) => (tag << 236n) + n) as [bigint, bigint]
	const log: PaidLog = { commitment, payer, amount: 30n, ephX, intake }
	const nullifiers = [0x2n, await siloedRequestCompletion({ token, commitment }), await siloedRequestEphemeralNullifier({ token, ephX })]
	const receipt: Receipt = {
		success: true,
		consistent: true,
		block,
		blockHash: hashOf(block),
		txIndex: 0,
		nullifiers,
		paid: [log],
		debits: [],
		anchored: "ok",
	}
	const event: RequestPaid = { ...log, txHash, block }
	return { event, receipt, leaf: aspLeaf(labelOf(ephX)) }
}

/**
 * A chain of `shields` and `payments`; `read` can answer a receipt read in place of the chain, by its count of
 * reads of that transaction so far. `calls` counts every read.
 */
function world(shields: Shield[], payments: { event: RequestPaid; receipt: Receipt }[] = []) {
	const calls = { announcements: 0, payments: 0, receipts: 0 }
	const reads = new Map<string, number>()
	const w = {
		shields,
		payments,
		calls,
		read: undefined as ((txHash: string, n: number, chain: Receipt) => Receipt) | undefined,
		src: undefined as unknown as BirthSource,
	}
	w.src = {
		syncedBlock: async () => PIN.number,
		blockHash: async (n) => (n === PIN.number ? PIN.hash : hashOf(n)),
		announcements: async (_, toBlock) => {
			calls.announcements++
			return w.shields
				.filter((s) => s.receipt.block <= toBlock)
				.flatMap((s) =>
					s.events.map((event) => {
						const block = s.found ?? s.receipt.block
						return { event, txHash: s.txHash, at: { block, hash: hashOf(block) } }
					}),
				)
		},
		requestLabel: async (_, ephX) => labelOf(ephX),
		payments: async (_, from, pin) => {
			calls.payments++
			return { payments: w.payments.map((p) => p.event).filter((p) => p.block >= from && p.block <= pin.number), through: pin.number }
		},
		receipt: async (_, txHash) => {
			calls.receipts++
			const n = (reads.get(txHash) ?? 0) + 1
			reads.set(txHash, n)
			const chain = w.shields.find((s) => s.txHash === txHash)?.receipt ?? w.payments.find((p) => p.event.txHash === txHash)?.receipt
			if (!chain) throw new Error(`no receipt for ${txHash}`)
			return w.read ? w.read(txHash, n, chain) : chain
		},
		isAncestor: async () => true,
	}
	return w
}

function reader(src: BirthSource, maxBirths?: number) {
	const logs: { event: string; fields: Record<string, unknown> }[] = []
	const r = new BirthReader(src, [token], intake, (event, fields) => logs.push({ event, fields }), maxBirths ? { maxBirths } : {})
	return { r, logs, full: () => logs.filter((l) => l.event === "births_full") }
}

const sorted = (l: readonly bigint[] | null) => (l === null ? null : [...l].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
const min = (l: bigint[]) => (sorted(l) as bigint[])[0] as bigint

describe("a full birth list", () => {
	it("leaves out the births past the cap in chain order, by block, then transaction, then leaf, and says so once", async () => {
		const a = await shield("0xa1", 2, 5, [0x51n])
		// The first transaction of block 3 carries the largest of the three leaves, so leaf order alone would pick the other two.
		const three = await Promise.all([0x52n, 0x53n, 0x54n].map((s) => shield("0x", 3, 0, [s])))
		const [last, ...rest] = [...three].sort((x, y) => ((x.leaves[0] as bigint) > (y.leaves[0] as bigint) ? -1 : 1))
		const b = await shield(
			"0xa2",
			3,
			0,
			(last as Shield).events.map((e) => e.secret),
		)
		const c = await shield(
			"0xa3",
			3,
			1,
			rest.flatMap((s) => s.events.map((e) => e.secret)),
		)
		const d = await shield("0xa4", 4, 0, [0x55n])
		const w = world([d, c, b, a])
		const { r, full } = reader(w.src, 3)
		const want = sorted([...a.leaves, ...b.leaves, min(c.leaves)])
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(want)
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(want)
		expect(full()).toHaveLength(1)
	})

	it("keeps a list at or below the cap exactly as it is, and says nothing", async () => {
		const shields = [await shield("0xa1", 2, 0, [0x51n]), await shield("0xa2", 3, 0, [0x52n, 0x53n])]
		const capped = reader(world(shields).src, 3)
		const open = reader(world(shields).src)
		const list = (await capped.r.leaves(PIN)).leaves
		expect(list).toEqual((await open.r.leaves(PIN)).leaves)
		expect(sorted(list)).toEqual(sorted(shields.flatMap((s) => s.leaves)))
		expect(capped.full()).toEqual([])
	})

	it("leaves out a birth that comes after a list exactly at the cap", async () => {
		const shields = [await shield("0xa1", 2, 0, [0x51n]), await shield("0xa2", 3, 0, [0x52n, 0x53n])]
		const w = world(shields)
		const { r, full } = reader(w.src, 3)
		const list = sorted((await r.leaves(PIN)).leaves)
		expect(list).toEqual(sorted(shields.flatMap((s) => s.leaves)))
		w.shields = [...shields, await shield("0xa3", 4, 0, [0x54n])]
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(list)
		expect(full().map((l) => l.fields)).toEqual([{ limit: 3, leftOut: 1 }])
	})

	// Fails if a list near the cap posts while an older birth is open: once admitted, it would push out a birth posted
	// before it.
	it("holds the list while an older birth that could enter is still open, then fills the cap in chain order", async () => {
		const older = await shield("0xa1", 3, 0, [0x51n])
		const later = [await shield("0xa2", 4, 0, [0x52n]), await shield("0xa3", 5, 0, [0x53n])]
		const w = world([older, ...later])
		// The node first answers a receipt that contradicts itself: refused for the tick, never kept.
		w.read = (txHash, n, chain) => (txHash === "0xa1" && n === 1 ? { ...chain, consistent: false } : chain)
		const { r } = reader(w.src, 2)
		expect((await r.leaves(PIN)).leaves).toBeNull()
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(sorted([...older.leaves, ...(later[0] as Shield).leaves]))
	})

	it("holds the list while an older birth's receipt read fails, and fixes the cutoff once it is judged", async () => {
		const older = await shield("0xa1", 3, 0, [0x51n])
		const later = [await shield("0xa2", 4, 0, [0x52n]), await shield("0xa3", 5, 0, [0x53n])]
		const w = world([...later, older])
		w.read = (txHash, n, chain) => {
			if (txHash === "0xa1" && n === 1) throw new Error("node down")
			return chain
		}
		const { r } = reader(w.src, 2)
		expect((await r.leaves(PIN)).leaves).toBeNull()
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(sorted([...older.leaves, ...(later[0] as Shield).leaves]))
	})

	// A commitment waits while any of its candidate payments is unjudged; once a newer one is refused, the older one is
	// admitted, so the commitment holds the cutoff from its oldest payment.
	it("counts a commitment with an unjudged payment from its oldest payment", async () => {
		const p = await payment(1n, "0xb1", 3)
		const other = { event: { ...p.event, txHash: "0xb2", block: 6 }, receipt: { ...p.receipt, block: 6, blockHash: hashOf(6) } }
		const later = [await shield("0xa2", 4, 0, [0x52n]), await shield("0xa3", 5, 0, [0x53n])]
		const w = world(later, [p, other])
		w.read = (txHash, n, chain) => {
			if (txHash !== "0xb2") return chain
			if (n === 1) throw new Error("node down")
			return { ...chain, success: false }
		}
		const { r } = reader(w.src, 2)
		const want = sorted([p.leaf, ...(later[0] as Shield).leaves])
		expect(sorted((await r.leaves({ number: 5, hash: hashOf(5) })).leaves)).toEqual(want)
		// A second payment of that commitment turns up unjudged: the commitment waits, and no newer birth takes its place.
		expect((await r.leaves(PIN)).leaves).toBeNull()
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(want)
	})

	// Fails if an open judgment counts from the finder's block alone: the PXE places the oldest birth above the next one,
	// and once it is judged the list would push out a posted birth.
	it("counts a judgment not final from the lower of its finder's block and its receipt's", async () => {
		const [first, misplaced, next] = [
			await shield("0xa1", 2, 0, [0x51n]),
			await shield("0xa2", 3, 0, [0x52n]),
			await shield("0xa3", 4, 0, [0x53n]),
		] as [Shield, Shield, Shield]
		misplaced.found = 6
		const w = world([first, misplaced, next])
		const { r } = reader(w.src, 2)
		expect((await r.leaves(PIN)).leaves).toBeNull()
		misplaced.found = undefined
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(sorted([...first.leaves, ...misplaced.leaves]))
	})

	it("never takes a receipt that names no position in its block as final", async () => {
		const [first, unplaced, next] = [
			await shield("0xa1", 2, 0, [0x51n]),
			await shield("0xa2", 3, 0, [0x52n]),
			await shield("0xa3", 4, 0, [0x53n]),
		] as [Shield, Shield, Shield]
		const w = world([first, unplaced, next])
		w.read = (txHash, n, chain) => (txHash === "0xa2" && n === 1 ? { ...chain, txIndex: undefined } : chain)
		const { r } = reader(w.src, 2)
		const held = await r.leaves(PIN)
		expect([held.leaves, held.counts.unresolved, held.counts.cap]).toEqual([null, 1, "held"])
		expect(sorted((await r.leaves(PIN)).leaves)).toEqual(sorted([...first.leaves, ...unplaced.leaves]))
	})

	// Fails if an admitted commitment with another open payment takes a second place: two births would read as three.
	it("gives a commitment in the list no second place while another of its payments is open", async () => {
		const s = await shield("0xa1", 2, 0, [0x51n])
		const p = await payment(1n, "0xb1", 3)
		const other = { event: { ...p.event, txHash: "0xb2", block: 6 }, receipt: { ...p.receipt, block: 6, blockHash: hashOf(6) } }
		const w = world([s], [p, other])
		w.read = (txHash, _, chain) => (txHash === "0xb2" ? { ...chain, consistent: false } : chain)
		const scan = await reader(w.src, 2).r.leaves(PIN)
		expect(sorted(scan.leaves)).toEqual(sorted([...s.leaves, p.leaf]))
		expect(scan.counts.cap).toBe("below")
	})

	// Fails if a payment refused for good still holds the cutoff from its block: no judgment open below the cutoff
	// could change the list.
	it("holds the cutoff from a commitment's payments that may stand, never from one refused for good", async () => {
		const shields = [await shield("0xa1", 2, 0, [0x51n]), await shield("0xa2", 3, 0, [0x52n]), await shield("0xa3", 4, 0, [0x53n])]
		const refused = await payment(1n, "0xb1", 1)
		const open = {
			event: { ...refused.event, txHash: "0xb2", block: 6 },
			receipt: { ...refused.receipt, block: 6, blockHash: hashOf(6) },
		}
		const w = world(shields, [refused, open])
		w.read = (txHash, _, chain) =>
			txHash === "0xb1" ? { ...chain, success: false } : txHash === "0xb2" ? { ...chain, consistent: false } : chain
		const scan = await reader(w.src, 2).r.leaves(PIN)
		expect(sorted(scan.leaves)).toEqual(sorted([...(shields[0] as Shield).leaves, ...(shields[1] as Shield).leaves]))
		expect(scan.counts.cap).toBe("full")
	})

	it("builds the same full list in a fresh reader, as after a restart", async () => {
		const shields = [await shield("0xa3", 4, 0, [0x53n]), await shield("0xa1", 2, 0, [0x51n]), await shield("0xa2", 2, 1, [0x52n])]
		const one = (await reader(world(shields).src, 2).r.leaves(PIN)).leaves
		const two = (await reader(world([...shields].reverse()).src, 2).r.leaves(PIN)).leaves
		expect(sorted(one)).toEqual(sorted(two))
		expect(one).toHaveLength(2)
	})
})

describe("a bot over a full birth list", () => {
	const SIGNER = {
		privateKey: `0x${"5e".repeat(31)}01` as const,
		binding: { chainId: 31337n, rollupVersion: 1n, registry: `0x${"0a".repeat(31)}01` as const },
		cadenceSec: 300n,
		windowSec: 600n,
		inclusionMarginSec: 144n,
		checkpointLagSec: 60n,
	}
	const root = (l: bigint[]) => buildLeanImt(l).root

	/** A registry, a pool list and Aztec's time that a test moves; `bot` makes a process over a fresh reader capped at 2. */
	async function stack() {
		const shields = [await shield("0xa1", 2, 0, [0x51n]), await shield("0xa2", 3, 0, [0x52n]), await shield("0xa3", 4, 0, [0x53n])]
		const w = world(shields)
		const s = { record: { ...EMPTY_RECORD } as RootRecord, pool: [1n, 2n].map(aspLeaf), time: 1_000n, l1: 10n, keep: -1n }
		const ports = (r: BirthReader): Ports => ({
			tip: async () => ({ number: PIN.number, hash: PIN.hash as `0x${string}`, time: s.time, checkpoint: PIN }),
			record: async () => s.record,
			poster: async () => 0xb07n,
			selectL1: async () => ({ number: s.l1, hash: `0x${s.l1.toString(16)}`, timestamp: s.time - 100n }),
			l1PublishBlock: async () => s.l1,
			aspRootAt: async () => root(s.pool),
			aspRoot: async () => root(s.pool),
			aspLeaves: async () => s.pool,
			birthLeaves: (tip) => r.leaves(tip),
			post: async (a, sent) => {
				sent()
				s.keep = a.keepPrior
				s.record = recordAfter(s.record, a)
				return { inclusionTime: s.time + 72n }
			},
			log: () => {},
		})
		const bot = () => {
			const signed: SignedRecord[] = []
			const signer = new RecordSigner(SIGNER, (x) => signed.push(x))
			const births = reader(w.src, 2)
			const p = new Poster(ports(births.r), new SnapshotBook(), { self: 0xb07n, inclusionMarginSec: 144n, signer })
			return { p, signed, full: births.full }
		}
		const move = (pool: bigint[]) => {
			s.pool = pool
			s.time += 30n
			s.l1 += 1n
		}
		const capped = sorted([...(shields[0] as Shield).leaves, ...(shields[1] as Shield).leaves]) as bigint[]
		return { s, w, bot, move, capped }
	}

	it("posts a pool removal and a pool addition over the capped birth list", async () => {
		const t = await stack()
		const { p } = t.bot()
		expect((await p.tick()).post).toBe(true)
		expect([t.s.record.birthSize, t.s.record.birthRoot]).toEqual([2n, root(t.capped)])
		t.move([1n].map(aspLeaf))
		expect((await p.tick()).post).toBe(true)
		t.move([1n, 3n, 4n].map(aspLeaf))
		expect((await p.tick()).post).toBe(true)
		expect([t.s.record.poolRoot, t.s.record.birthRoot]).toEqual([root([1n, 3n, 4n].map(aspLeaf)), root(t.capped)])
	})

	// Fails if the bot says the list is full on every tick, if a birth past the cap is not judged or stops a post, if a
	// judgment pending past the cap holds the list, or if a removal keeps the record's root.
	it("posts on over the capped list as births past the cap arrive, removals included, and says it is full once", async () => {
		const t = await stack()
		const { p, full } = t.bot()
		const read = new Set<string>()
		t.w.read = (txHash, _, chain) => {
			read.add(txHash)
			if (txHash === "0xa5") throw new Error("receipt not served")
			return chain
		}
		expect((await p.tick()).post).toBe(true)
		t.w.shields.push(await shield("0xa4", 5, 0, [0x54n]))
		t.move([1n].map(aspLeaf))
		expect((await p.tick()).post).toBe(true)
		expect([t.s.record.poolRoot, t.s.record.priorRoot, t.s.keep]).toEqual([root([1n].map(aspLeaf)), 0n, 0n])
		const before = t.s.record.root
		t.w.shields.push(await shield("0xa5", 6, 0, [0x55n]))
		t.move([1n, 5n].map(aspLeaf))
		expect((await p.tick()).post).toBe(true)
		expect([t.s.record.poolRoot, t.s.record.birthRoot, t.s.record.birthSize]).toEqual([root([1n, 5n].map(aspLeaf)), root(t.capped), 2n])
		expect([t.s.keep, [...read].sort()]).toEqual([before, ["0xa1", "0xa2", "0xa3", "0xa4", "0xa5"]])
		expect(full().map((l) => l.fields)).toEqual([{ limit: 2, leftOut: 1 }])
	})

	it("rebuilds the registry's birth root after a restart, and signs it", async () => {
		const t = await stack()
		expect((await t.bot().p.tick()).post).toBe(true)
		const fresh = t.bot()
		t.s.time += 30n
		await fresh.p.tick()
		expect(fresh.signed.map((x) => x.lists.birth)).toEqual([t.capped])
		expect(fresh.signed.at(-1)?.signed.record.birthRoot).toBe(t.s.record.birthRoot)
	})
})
