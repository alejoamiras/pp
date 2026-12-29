import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, BN254_P } from "@pp/bridge-spec"
import { siloedRequestCompletion, siloedRequestEphemeralNullifier } from "@pp/bridge-spec/birth"
import { describe, expect, it } from "vitest"
import type { PaidLog, Receipt, RequestPaid } from "./check"
import { type BirthSource, BirthReader } from "./reader"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
// Wide values: a short one would turn up by chance inside the hashes the leak check searches.
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const payer = AztecAddress.fromBigIntUnsafe(0x2f3e4d5c6b7a8998a7b6c5d4e3f201122334455667788990aabbccddeeff0011n)
const stranger = AztecAddress.fromBigIntUnsafe(0x0e02n)
const PIN = 10
const AT = { number: PIN, hash: "0x01" }

/** The label the intake's PXE derives: any injective stand-in, since the TXE suite covers the ECDH. */
const labelOf = (ephX: bigint) => ephX ^ 0x1abe1n

type Req = { payment: Receipt; event: RequestPaid; label: bigint }

const receipt = (block: number, nullifiers: bigint[], paid: PaidLog[] = []): Receipt => ({
	success: true,
	consistent: true,
	block,
	blockHash: `0x0${block}`,
	txIndex: 0,
	nullifiers,
	paid,
	debits: [],
	anchored: "ok",
})

const UNMINED: Receipt = {
	success: false,
	consistent: true,
	block: Number.POSITIVE_INFINITY,
	nullifiers: [],
	paid: [],
	debits: [],
	anchored: "not_ancestor",
}

/** A request paid in tx `b` by `payer` with `amount` under `under`, a block below the pin. */
async function paid(n: bigint, b = `0xb${n}`, amount = 30n, under = intake): Promise<Req> {
	const [commitment, ephX] = [0xc0c0n, 0xe9e9n].map((tag) => (tag << 236n) + n) as [bigint, bigint]
	const log = { commitment, payer, amount, ephX, intake: under }
	const nullifiers = [0x2n, await siloedRequestCompletion({ token, commitment }), await siloedRequestEphemeralNullifier({ token, ephX })]
	return { payment: receipt(7, nullifiers, [log]), event: { ...log, txHash: b, block: 7 }, label: labelOf(ephX) }
}

type World = { payments: RequestPaid[]; receipts: Record<string, Receipt>; hashes?: string[]; deriving?: () => void }

const world = (...reqs: Req[]): World => ({
	payments: reqs.map((r) => r.event),
	receipts: Object.fromEntries(reqs.map((r) => [r.event.txHash, r.payment])),
})

/** A source over `w` that records each receipt read and each label derived. */
function source(w: World) {
	const reads: string[] = []
	const derived: bigint[] = []
	const src: BirthSource = {
		syncedBlock: async () => PIN,
		blockHash: async () => w.hashes?.shift() ?? AT.hash,
		announcements: async () => [],
		payments: async (_, from, pin) => ({ payments: w.payments.filter((p) => p.block >= from), through: pin.number }),
		receipt: async (_, txHash) => {
			reads.push(txHash)
			return w.receipts[txHash] ?? UNMINED
		},
		requestLabel: async (_, ephX) => {
			w.deriving?.()
			derived.push(ephX)
			return labelOf(ephX)
		},
		isAncestor: async () => true,
	}
	return { src, reads, derived }
}

/** One full scan of `w` by a fresh reader. */
async function scan(w: World) {
	const logs: string[] = []
	const { src, reads, derived } = source(w)
	const reader = new BirthReader(src, [token], intake, (event, f) => logs.push(`${event} ${f.txHash} ${f.reason}`))
	const { leaves, counts } = await reader.leaves(AT)
	return { leaves, counts, logs, reads, derived }
}

const leaf = (r: Req) => aspLeaf(r.label)

describe("a sealed payment request", () => {
	it("is admitted once its one payment under the bot's intake stands, under the label the intake's PXE derives", async () => {
		const r = await paid(1n)
		// The pinned block itself is not above the pin.
		r.payment = receipt(PIN, r.payment.nullifiers, r.payment.paid)
		r.event.block = PIN
		expect(await scan(world(r))).toMatchObject({ leaves: [leaf(r)], logs: [], reads: ["0xb1"], derived: [r.event.ephX] })
	})

	it("skips a payment under another intake: no leaf, no refusal and no label derived", async () => {
		const r = await paid(1n, "0xb1", 30n, stranger)
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: [], reads: ["0xb1"], derived: [], counts: { pending: 0 } })
	})

	it("is refused when its payment reverted or lacks the completion nullifier, the nullifier over E.x or its log", async () => {
		const r = await paid(1n)
		r.payment.success = false
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb1 reverted"] })
		const s = await paid(2n)
		s.payment.nullifiers.splice(1, 1)
		expect(await scan(world(s))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb2 no_completion"] })
		const t = await paid(3n)
		t.payment.nullifiers.splice(2, 1)
		expect(await scan(world(t))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb3 no_ephemeral"], derived: [] })
		const u = await paid(4n)
		u.payment.paid = []
		expect(await scan(world(u))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb4 no_log"] })
	})

	it("is refused, logging no raw value, when its E.x is out of range", async () => {
		const r = await paid(1n)
		const bad = BN254_P + 0x7a6b5c4d3e2f1n
		r.payment.paid = r.payment.paid.map((p) => ({ ...p, ephX: bad }))
		const { leaves, logs } = await scan(world(r))
		expect([leaves, logs]).toEqual([[], ["payment_refused 0xb1 invalid_fields"]])
		for (const form of [bad.toString(), bad.toString(16)]) expect(logs.join("\n")).not.toContain(form)
	})

	it("is refused as double_paid when two payments of its commitment stand", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.receipts["0xb9"] = { ...r.payment, paid: [{ ...r.payment.paid[0], payer: stranger, amount: 1n } as PaidLog] }
		w.payments.push({ ...r.event, txHash: "0xb9" })
		expect(await scan(w)).toMatchObject({ leaves: [], logs: ["payment_refused 0xb1 double_paid", "payment_refused 0xb9 double_paid"] })
	})

	it("is refused as duplicate, with the other, when two commitments derive one label", async () => {
		const [one, two] = [await paid(1n), await paid(2n)]
		for (const p of two.payment.paid) p.ephX = one.event.ephX
		two.payment.nullifiers[2] = one.payment.nullifiers[2] as bigint
		expect(await scan(world(one, two))).toMatchObject({
			leaves: [],
			logs: ["payment_refused 0xb1 duplicate", "payment_refused 0xb2 duplicate"],
		})
	})

	it("matches each request to its own log when one tx pays two", async () => {
		const [one, two] = [await paid(1n, "0xb1", 10n), await paid(2n, "0xb1", 20n)]
		const both = {
			...one.payment,
			nullifiers: [...one.payment.nullifiers, ...two.payment.nullifiers],
			paid: [...one.payment.paid, ...two.payment.paid],
		}
		const w = world(one, two)
		w.receipts["0xb1"] = both
		const { leaves, logs, reads } = await scan(w)
		expect(new Set(leaves)).toEqual(new Set([leaf(one), leaf(two)]))
		expect([logs, reads]).toEqual([[], ["0xb1"]])
	})

	it("reads and counts once a payment the endpoint reports twice", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.payments.push({ ...r.event })
		expect(await scan(w)).toMatchObject({ leaves: [leaf(r)], logs: [], reads: ["0xb1"], counts: { paidEvents: 1, requests: 1 } })
	})

	it("is refused while its payment's effect is not in its block or its block is not the pin's ancestor, or the query misplaces it", async () => {
		const r = await paid(1n)
		r.payment.anchored = "not_in_block"
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb1 not_in_block"], counts: { unresolved: 1 } })
		const s = await paid(2n)
		s.payment.anchored = "not_ancestor"
		expect(await scan(world(s))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb2 not_ancestor"] })
		const t = await paid(3n)
		t.event = { ...t.event, block: 6 }
		expect(await scan(world(t))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb3 inconsistent"], counts: { unresolved: 1 } })
	})

	it("across a reorg: throws on a moved pin, waits on a payment above it, and follows the payment that replaced another", async () => {
		const r = await paid(1n)
		const moved = new BirthReader(source({ ...world(r), hashes: ["0x02"] }).src, [token], intake, () => {})
		await expect(moved.leaves(AT)).rejects.toThrow("block 10 changed during the birth scan")

		const above = await paid(2n)
		above.payment = receipt(PIN + 1, above.payment.nullifiers, above.payment.paid)
		expect(await scan(world(above))).toMatchObject({ leaves: [], logs: [] })

		// B was pruned back to the mempool and another code holder's B′ landed instead.
		const w = world(r)
		expect((await scan(w)).leaves).toEqual([leaf(r)])
		const other = AztecAddress.fromBigIntUnsafe(0x0a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829n)
		w.receipts["0xb1"] = UNMINED
		w.receipts["0xb1p"] = { ...r.payment, paid: [{ ...r.payment.paid[0], payer: other, amount: 40n } as PaidLog] }
		w.payments.push({ ...r.event, payer: other, amount: 40n, txHash: "0xb1p" })
		expect(await scan(w)).toMatchObject({ leaves: [leaf(r)], logs: [] })
	})

	it("is admitted while a second payment of its commitment is unresolved, and that shows as contested", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.receipts["0xb9"] = { ...r.payment, anchored: "not_in_block" }
		w.payments.push({ ...r.event, txHash: "0xb9" })
		expect(await scan(w)).toMatchObject({ leaves: [leaf(r)], counts: { unresolved: 1, contested: 1 } })
	})

	it("returns no set while the intake's PXE cannot derive its label, and admits it once it can", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.deriving = () => {
			throw new Error("PXE down")
		}
		const { src } = source(w)
		const reader = new BirthReader(src, [token], intake, () => {})
		expect(await reader.leaves(AT)).toMatchObject({ leaves: null, counts: { pending: 1 } })
		w.deriving = undefined
		expect((await reader.leaves(AT)).leaves).toEqual([leaf(r)])
	})

	it("keeps its judged payment and label, so a later tick neither reads nor derives again", async () => {
		const r = await paid(1n)
		const { src, reads, derived } = source(world(r))
		const reader = new BirthReader(src, [token], intake, () => {})
		expect((await reader.leaves(AT)).leaves).toEqual([leaf(r)])
		expect((await reader.leaves(AT)).leaves).toEqual([leaf(r)])
		expect([reads, derived]).toEqual([["0xb1"], [r.event.ephX]])
	})
})
