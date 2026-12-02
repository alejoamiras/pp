import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, BN254_P } from "@pp/bridge-spec"
import { requestKeyHash, requestLabel, siloedRequestCompletion, siloedRequestNullifier, siloedRequestValidity } from "@pp/bridge-spec/birth"
import { describe, expect, it } from "vitest"
import type { Receipt, RequestPaid } from "./check"
import { type BirthSource, BirthReader, type FoundRequest } from "./reader"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
// Wide values: a short one would turn up by chance inside the hashes the leak check searches.
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const payer = AztecAddress.fromBigIntUnsafe(0x2f3e4d5c6b7a8998a7b6c5d4e3f201122334455667788990aabbccddeeff0011n)
const stranger = AztecAddress.fromBigIntUnsafe(0x0e02n)
const PIN = 10
const AT = { number: PIN, hash: "0x01" }

type Req = { found: FoundRequest; opening: Receipt; payment: Receipt; event: RequestPaid }

const receipt = (block: number, nullifiers: bigint[], paid: Receipt["paid"] = []): Receipt => ({
	success: true,
	consistent: true,
	block,
	blockHash: `0x0${block}`,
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

/** A request opened in tx `a` and paid in tx `b` by `payer` with `amount`, each a block below the pin. */
async function paid(n: bigint, a = `0xa${n}`, b = `0xb${n}`, amount = 30n): Promise<Req> {
	const [secret, key, commitment] = [0x5ec0n, 0x6e70n, 0xc0c0n].map((tag) => (tag << 236n) + n) as [bigint, bigint, bigint]
	const keyHash = requestKeyHash({ key })
	const label = requestLabel({ token, birthSecret: secret })
	const opened = [
		await siloedRequestNullifier({ token, birthSecret: secret }),
		await siloedRequestValidity({ token, commitment, keyHash, intake }),
	]
	const completion = await siloedRequestCompletion({ token, commitment })
	return {
		found: { event: { label, secret, keyHash, commitment }, txHash: a, at: { block: 5, hash: "0x05" } },
		opening: receipt(5, [0x1n, ...opened]),
		payment: receipt(7, [0x2n, completion], [{ commitment, payer, amount }]),
		event: { commitment, payer, amount, txHash: b, block: 7 },
	}
}

type World = { requests: FoundRequest[]; payments: RequestPaid[]; receipts: Record<string, Receipt>; hashes?: string[] }

const world = (...reqs: Req[]): World => ({
	requests: reqs.map((r) => r.found),
	payments: reqs.map((r) => r.event),
	receipts: Object.fromEntries(
		reqs.flatMap((r) => [
			[r.found.txHash, r.opening],
			[r.event.txHash, r.payment],
		]),
	),
})

/** A source over `w` whose PXE finds each opening in its receipt's block, and that records each receipt read. */
function source(w: World) {
	const reads: string[] = []
	const src: BirthSource = {
		syncedBlock: async () => PIN,
		blockHash: async () => w.hashes?.shift() ?? AT.hash,
		announcements: async () => [],
		requests: async () =>
			w.requests.map((f) => {
				const r = w.receipts[f.txHash]
				return r && Number.isFinite(r.block) ? { ...f, at: { block: r.block, hash: r.blockHash ?? "" } } : f
			}),
		payments: async (_, from) => w.payments.filter((p) => p.block >= from),
		receipt: async (_, txHash) => {
			reads.push(txHash)
			return w.receipts[txHash] ?? UNMINED
		},
		isAncestor: async () => true,
	}
	return { src, reads }
}

/** One full scan of `w` by a fresh reader. */
async function scan(w: World) {
	const logs: string[] = []
	const { src, reads } = source(w)
	const reader = new BirthReader(src, [token], intake, (event, f) => logs.push(`${event} ${f.txHash} ${f.reason}`))
	const { leaves, counts } = await reader.leaves(AT)
	return { leaves, counts, logs, reads }
}

const leaf = (r: Req) => aspLeaf(r.found.event.label)

describe("a payment request", () => {
	it("is admitted once its opening and its one payment stand", async () => {
		const r = await paid(1n)
		// The pinned block itself is not above the pin.
		r.opening = receipt(PIN, r.opening.nullifiers)
		expect(await scan(world(r))).toMatchObject({ leaves: [leaf(r)], logs: [], reads: [r.found.txHash, r.event.txHash] })
	})

	it("is refused when its opening reverted, and its payment is not read", async () => {
		const r = await paid(1n)
		r.opening.success = false
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 reverted"], reads: ["0xa1"] })
	})

	it("is refused when its opening is above the pin", async () => {
		const r = await paid(1n)
		r.opening = receipt(PIN + 1, r.opening.nullifiers)
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 above_pin"] })
	})

	it("is refused when its label is not the request label of its secret", async () => {
		const r = await paid(1n)
		r.found.event.label += 1n
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 label_mismatch"] })
	})

	it("is refused when its opening lacks the request nullifier", async () => {
		const r = await paid(1n)
		r.opening.nullifiers.splice(1, 1)
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 no_nullifier"] })
	})

	it("is refused when its opening lacks the validity nullifier for the intake the bot serves", async () => {
		const r = await paid(1n)
		r.opening.nullifiers.splice(2, 1)
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 no_validity"] })
		// One opened for another intake pushed that intake's validity nullifier, not this one's.
		const other = await paid(2n)
		const keyHash = other.found.event.keyHash
		other.opening.nullifiers[2] = await siloedRequestValidity({
			token,
			commitment: other.found.event.commitment,
			keyHash,
			intake: stranger,
		})
		expect(await scan(world(other))).toMatchObject({ leaves: [], logs: ["request_refused 0xa2 no_validity"] })
	})

	it("is refused, logging no raw value, when a field is out of range", async () => {
		const r = await paid(1n)
		const bad = BN254_P + 0x7a6b5c4d3e2f1n
		r.found.event.secret = bad
		const { leaves, logs, reads } = await scan(world(r))
		expect([leaves, logs, reads]).toEqual([[], ["request_refused 0xa1 invalid_fields"], []])
		const text = logs.join("\n")
		for (const form of [bad.toString(), bad.toString(16)]) expect(text).not.toContain(form)
	})

	it("is refused, with its siblings, when two openings in one tx come with a mixed announcement", async () => {
		const [one, two] = [await paid(1n, "0xa1"), await paid(2n, "0xa1")]
		one.opening.nullifiers.push(...two.opening.nullifiers)
		const w = world(one, two)
		w.receipts["0xa1"] = one.opening
		// The first opening's label and secret with the second's key hash and commitment: every check passes.
		const { label, secret } = one.found.event
		w.requests.push({ event: { ...two.found.event, label, secret }, txHash: "0xa1", at: one.found.at })
		expect(await scan(w)).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 duplicate"] })
	})

	it("counts a repeated identical event once", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.requests.push({ ...r.found, event: { ...r.found.event } })
		expect(await scan(w)).toMatchObject({ leaves: [leaf(r)], logs: [], counts: { requests: 1 } })
	})

	it("reads and counts once a payment the endpoint reports twice", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.payments.push({ ...r.event })
		expect(await scan(w)).toMatchObject({ leaves: [leaf(r)], logs: [], reads: ["0xa1", "0xb1"], counts: { paidEvents: 1 } })
	})

	it("matches each request to its own log when one tx pays two", async () => {
		const [one, two] = [await paid(1n, "0xa1", "0xb1", 10n), await paid(2n, "0xa2", "0xb1", 20n)]
		const both = {
			...one.payment,
			nullifiers: [...one.payment.nullifiers, ...two.payment.nullifiers],
			paid: [...one.payment.paid, ...two.payment.paid],
		}
		const w = world(one, two)
		w.receipts["0xb1"] = both
		const { leaves, logs, reads } = await scan(w)
		expect(new Set(leaves)).toEqual(new Set([leaf(one), leaf(two)]))
		expect([logs, reads.sort()]).toEqual([[], ["0xa1", "0xa2", "0xb1"]])
	})

	it("is refused when its opening's effect is not in its block, and stays out while its payment's is not", async () => {
		const r = await paid(1n)
		r.opening.anchored = "not_in_block"
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 not_in_block"], counts: { unresolved: 1 } })
		const s = await paid(2n)
		s.payment.anchored = "not_in_block"
		expect(await scan(world(s))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb2 not_in_block"], counts: { unresolved: 1 } })
	})

	it("refuses a payment that lacks the completion nullifier or whose block is not the pin's ancestor, and an opening of such a block", async () => {
		const r = await paid(1n)
		r.payment.nullifiers = [0x2n]
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb1 no_completion"] })
		const s = await paid(2n)
		s.payment.anchored = "not_ancestor"
		expect(await scan(world(s))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb2 not_ancestor"] })
		const t = await paid(3n)
		t.opening.anchored = "not_ancestor"
		expect(await scan(world(t))).toMatchObject({ leaves: [], logs: ["request_refused 0xa3 not_ancestor"] })
	})

	it("refuses, as inconsistent, a payment the log query places in another block than its anchored receipt", async () => {
		const r = await paid(1n)
		r.event = { ...r.event, block: 6 }
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb1 inconsistent"], counts: { unresolved: 1 } })
	})

	it("across a reorg between its opening and payment: throws on a moved pin, waits on a payment above it, and follows the payment that replaced another", async () => {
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
		w.receipts["0xb1p"] = { ...r.payment, paid: [{ commitment: r.event.commitment, payer: other, amount: 40n }] }
		w.payments.push({ ...r.event, payer: other, amount: 40n, txHash: "0xb1p" })
		expect(await scan(w)).toMatchObject({ leaves: [leaf(r)], logs: [] })
	})

	it("is refused as double_paid when two payments of its commitment stand", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.receipts["0xb9"] = { ...r.payment, paid: [{ commitment: r.event.commitment, payer: stranger, amount: 1n }] }
		w.payments.push({ ...r.event, txHash: "0xb9" })
		expect(await scan(w)).toMatchObject({ leaves: [], logs: ["request_refused 0xa1 double_paid"] })
	})

	it("is admitted while a second payment of its commitment is unresolved, and that shows as contested", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.receipts["0xb9"] = { ...r.payment, anchored: "not_in_block" }
		w.payments.push({ ...r.event, txHash: "0xb9" })
		expect(await scan(w)).toMatchObject({ leaves: [leaf(r)], counts: { unresolved: 1, contested: 1 } })
	})

	it("stays out while unpaid: no log and no receipt read", async () => {
		const r = await paid(1n)
		expect(await scan({ ...world(r), payments: [] })).toMatchObject({ leaves: [], logs: [], reads: [] })
	})

	it("stays out when its only payment reverted", async () => {
		const r = await paid(1n)
		r.payment.success = false
		expect(await scan(world(r))).toMatchObject({ leaves: [], logs: ["payment_refused 0xb1 reverted"] })
	})

	it("keeps its judged opening and payment, so a later tick reads neither again", async () => {
		const r = await paid(1n)
		const { src, reads } = source(world(r))
		const reader = new BirthReader(src, [token], intake, () => {})
		expect((await reader.leaves(AT)).leaves).toEqual([leaf(r)])
		expect((await reader.leaves(AT)).leaves).toEqual([leaf(r)])
		expect(reads).toEqual(["0xa1", "0xb1"])
	})
})
