import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import { siloedRequestCompletion, siloedRequestEphemeralNullifier } from "@pp/bridge-spec/birth"
import type { RootRecord } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { type Ports, Poster } from "../loop"
import { RecordSigner, type SignedRecord } from "../record-signer"
import { SnapshotBook } from "../server"
import { EMPTY_RECORD, recordAfter } from "../../test/fake-registry"
import type { PaidLog, Receipt, RequestPaid } from "./check"
import type { Refused, Tally } from "./combine"
import { type BirthPin, type BirthSource, BirthReader, sum } from "./reader"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
const other = AztecAddress.fromBigIntUnsafe(0x7002n)
// Wide values: a short one would turn up by chance inside the hashes the leak check searches.
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const payer = AztecAddress.fromBigIntUnsafe(0x2f3e4d5c6b7a8998a7b6c5d4e3f201122334455667788990aabbccddeeff0011n)
const PIN: BirthPin = { number: 10, hash: "0x0a" }
const hashOf = (block: number) => `0x${block.toString(16).padStart(2, "0")}`
const labelOf = (ephX: bigint) => ephX ^ 0x1abe1n

/** Request `n` of token `t` paid alone in block `block`. */
async function paid(n: bigint, block: number, t = token) {
	const [commitment, ephX] = [0xc0c0n, 0xe9e9n].map((tag) => (tag << 236n) + n) as [bigint, bigint]
	const log: PaidLog = { commitment, payer, amount: 30n, ephX, intake }
	const nullifiers = [
		0x2n,
		await siloedRequestCompletion({ token: t, commitment }),
		await siloedRequestEphemeralNullifier({ token: t, ephX }),
	]
	const txHash = `0xb${n}`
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
	return { event, receipt, leaf: aspLeaf(labelOf(ephX)), token: t }
}

/**
 * A node that answers at most `size` payments a window and, as a full window must, ends it at the last block it
 * holds whole. `asked` records where each window starts, by token.
 */
function windowed(payments: Awaited<ReturnType<typeof paid>>[], size: number) {
	const asked: number[] = []
	const byToken = new Map<string, number[]>()
	const src: BirthSource = {
		syncedBlock: async () => PIN.number,
		blockHash: async (n) => hashOf(n),
		announcements: async () => [],
		requestLabel: async (_, ephX) => labelOf(ephX),
		payments: async (t, from, pin) => {
			asked.push(from)
			byToken.set(t.toString(), [...(byToken.get(t.toString()) ?? []), from])
			const found = payments
				.filter((p) => p.token.equals(t))
				.map((p) => p.event)
				.filter((p) => p.block >= from && p.block <= pin.number)
			const open = found[size - 1]?.block
			if (open === undefined) return { payments: found, through: pin.number }
			return { payments: found.filter((p) => p.block < open), through: open - 1 }
		},
		receipt: async (_, txHash) => {
			const p = payments.find((q) => q.event.txHash === txHash)
			if (!p) throw new Error(`no receipt for ${txHash}`)
			return p.receipt
		},
		isAncestor: async () => true,
	}
	return { src, asked, byToken }
}

const sorted = (l: readonly bigint[] | null) => (l === null ? null : [...l].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))

describe("a payment scan in windows", () => {
	// Seven requests paid one to a block, in blocks 2 to 8, read three payments a window: four windows to the pin.
	it("reads on from the last whole block each tick, returns no list before it reaches the pin, and again after a restart", async () => {
		const payments = await Promise.all([2, 3, 4, 5, 6, 7, 8].map((block, i) => paid(BigInt(i + 1), block)))
		const all = sorted(payments.map((p) => p.leaf))
		const node = windowed(payments, 3)
		const ticks = async (reader: BirthReader, n: number) => {
			const out = []
			for (let i = 0; i < n; i++) out.push(await reader.leaves(PIN))
			return out
		}
		const first = await ticks(new BirthReader(node.src, [token], intake, () => {}), 5)
		expect(first.map((s) => s.leaves && sorted(s.leaves))).toEqual([null, null, null, all, all])
		expect(first.map((s) => s.counts.paidThrough)).toEqual([3, 5, 7, 10, 10])
		expect(first.map((s) => s.counts.pending)).toEqual([0, 0, 0, 0, 0])
		expect(node.asked).toEqual([1, 4, 6, 8])
		// A restart halfway through starts over and completes the same way.
		await ticks(new BirthReader(node.src, [token], intake, () => {}), 2)
		const again = await ticks(new BirthReader(node.src, [token], intake, () => {}), 4)
		expect(again.map((s) => s.leaves && sorted(s.leaves))).toEqual([null, null, null, all])
	})

	type Window = Awaited<ReturnType<BirthSource["payments"]>>
	const bad: [string, (w: Window, later: RequestPaid) => Window][] = [
		["a fraction for its end", (w) => ({ ...w, through: 5.5 })],
		["a numeric string for its end", (w) => ({ ...w, through: "5" as unknown as number })],
		["no number for its end", (w) => ({ ...w, through: Number.NaN })],
		["an end before its start", (w) => ({ ...w, through: 3 })],
		["an end past the pin", (w) => ({ ...w, through: 11 })],
		["a payment inside the pin but past its end", (w, later) => ({ ...w, payments: [...w.payments, later] })],
		["a payment at no whole block", (w) => ({ ...w, payments: w.payments.map((p, i) => (i === 0 ? { ...p, block: 4.5 } : p)) })],
	]
	it.each(bad)("refuses a window with %s, keeping the facts and the progress it had", async (_, distort) => {
		const payments = await Promise.all([2, 3, 4, 5, 6, 7, 8].map((block, i) => paid(BigInt(i + 1), block)))
		const node = windowed(payments, 3)
		const reader = new BirthReader(node.src, [token], intake, () => {})
		expect((await reader.leaves(PIN)).counts.paidThrough).toBe(3)
		const before = reader.position
		const honest = node.src.payments
		node.src.payments = async (t, from, pin) =>
			distort(await honest(t, from, pin), (payments[5] as Awaited<ReturnType<typeof paid>>).event)
		await expect(reader.leaves(PIN)).rejects.toThrow(/^payment query for blocks 4 to /)
		expect(reader.position).toEqual(before)
		node.src.payments = honest
		expect((await reader.leaves(PIN)).counts.paidThrough).toBe(5)
		expect(node.asked).toEqual([1, 4, 4])
	})

	it("reads no window again for a token at the pin, and returns no list until every token is there", async () => {
		const ahead = await paid(9n, 2, other)
		const behind = await Promise.all([2, 3, 4, 5, 6, 7, 8].map((block, i) => paid(BigInt(i + 1), block)))
		const node = windowed([ahead, ...behind], 3)
		const reader = new BirthReader(node.src, [token, other], intake, () => {})
		const scans = []
		for (let i = 0; i < 4; i++) scans.push(await reader.leaves(PIN))
		expect(scans.map((s) => s.leaves && sorted(s.leaves))).toEqual([null, null, null, sorted([ahead, ...behind].map((p) => p.leaf))])
		expect([node.byToken.get(token.toString()), node.byToken.get(other.toString())]).toEqual([[1, 4, 6, 8], [1]])
	})

	it("at the cap, returns no list and says nothing of a full one until the windows reach the pin", async () => {
		const payments = await Promise.all([2, 3, 4, 5, 6, 7, 8].map((block, i) => paid(BigInt(i + 1), block)))
		const logs: string[] = []
		const reader = new BirthReader(windowed(payments, 5).src, [token], intake, (event) => logs.push(event), { maxBirths: 2 })
		const first = await reader.leaves(PIN)
		expect([first.leaves, first.counts.cap, first.counts.paidThrough, logs]).toEqual([null, "held", 5, []])
		const second = await reader.leaves(PIN)
		expect([sorted(second.leaves), second.counts.cap, logs]).toEqual([
			sorted(payments.slice(0, 2).map((p) => p.leaf)),
			"full",
			["births_full"],
		])
	})

	// Each tick tallies the refusals of all kept history; one call takes well under a million arguments.
	it("sums refusals past one call's argument limit", () => {
		const refusal: Refused = { event: "payment_refused", txHash: "0xb1", reason: "duplicate" }
		const many: Tally = {
			placed: new Map(),
			open: { from: Number.POSITIVE_INFINITY, slots: 0 },
			refused: new Array(2_000_000).fill(refusal),
			pending: 0,
			unresolved: 0,
			contested: 0,
		}
		expect(sum([many, many]).refused).toHaveLength(4_000_000)
	})
})

describe("a bot over a payment scan in windows", () => {
	const SIGNER = {
		privateKey: `0x${"5e".repeat(31)}01` as const,
		binding: { chainId: 31337n, rollupVersion: 1n, registry: `0x${"0a".repeat(31)}01` as const },
		cadenceSec: 300n,
		windowSec: 600n,
		inclusionMarginSec: 144n,
		checkpointLagSec: 60n,
	}
	const root = (l: bigint[]) => buildLeanImt(l).root

	// Fails if a scan short of the pin hands the loop a list, which the bot would post with only the births of the
	// windows read so far, or if a removal keeps the record's root.
	it("holds every post until the windows reach the pin, posts a removal after them, and does the same after a restart", async () => {
		// Seven requests paid one to a block, in blocks 2 to 8, served in windows that end before the third payment's
		// block: two, two, two and one payments, four ticks to the pin.
		const payments = await Promise.all([2, 3, 4, 5, 6, 7, 8].map((block, i) => paid(BigInt(i + 1), block)))
		const all = sorted(payments.map((p) => p.leaf)) as bigint[]
		const node = windowed(payments, 3)
		const s = { record: { ...EMPTY_RECORD } as RootRecord, pool: [1n, 2n, 3n].map(aspLeaf), time: 1_000n, l1: 10n, keep: -1n }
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
			const r = new BirthReader(node.src, [token], intake, () => {})
			return { p: new Poster(ports(r), new SnapshotBook(), { self: 0xb07n, inclusionMarginSec: 144n, signer }), signed }
		}
		const ticks = async (p: Poster, n: number) => {
			const out = []
			for (let i = 0; i < n; i++) {
				out.push(await p.tick())
				s.time += 30n
				s.l1 += 1n
			}
			return out.map((r) => (r.post ? "posted" : r.reason))
		}
		const held = ["births_pending", "births_pending", "births_pending"]
		const posted = () => [s.record.poolRoot, s.record.priorRoot, s.keep, s.record.birthRoot]

		const first = bot()
		expect(await ticks(first.p, 4)).toEqual([...held, "posted"])
		expect([s.record.birthRoot, s.record.birthSize]).toEqual([root(all), 7n])
		expect(await ticks(first.p, 1)).toEqual(["unchanged"])
		expect(first.signed.map((x) => x.lists.birth)).toEqual([[], all])
		s.pool = [1n, 2n].map(aspLeaf)
		expect(await ticks(first.p, 1)).toEqual(["posted"])
		expect(posted()).toEqual([root(s.pool), 0n, 0n, root(all)])

		const fresh = bot()
		s.pool = [1n].map(aspLeaf)
		expect(await ticks(fresh.p, 3)).toEqual(held)
		expect(fresh.signed).toEqual([])
		expect(await ticks(fresh.p, 1)).toEqual(["posted"])
		expect(posted()).toEqual([root(s.pool), 0n, 0n, root(all)])
		expect(fresh.signed.map((x) => x.lists.birth)).toEqual([all])
	})
})
