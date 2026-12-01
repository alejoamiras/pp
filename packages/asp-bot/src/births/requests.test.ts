import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, BN254_P } from "@pp/bridge-spec"
import { requestKeyHash, requestLabel, siloedRequestCompletion, siloedRequestNullifier, siloedRequestValidity } from "@pp/bridge-spec/birth"
import { describe, expect, it } from "vitest"
import type { Receipt, RequestPaid } from "./check"
import { type BirthSource, BirthReader, type FoundRequest } from "./reader"
import { scanRequests } from "./requests"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
// Wide values: a short one would turn up by chance inside the hashes the leak check searches.
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const payer = AztecAddress.fromBigIntUnsafe(0x2f3e4d5c6b7a8998a7b6c5d4e3f201122334455667788990aabbccddeeff0011n)
const stranger = AztecAddress.fromBigIntUnsafe(0x0e02n)
const PIN = 10
const AT = { number: PIN, hash: "0x01" }

type Req = { found: FoundRequest; opening: Receipt; payment: Receipt; event: RequestPaid }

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
		found: { event: { label, secret, keyHash, commitment }, txHash: a },
		opening: { success: true, block: 5, nullifiers: [0x1n, ...opened], paid: [] },
		payment: { success: true, block: 7, nullifiers: [0x2n, completion], paid: [{ commitment, payer, amount }] },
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

/** A source over `w` that anchors every receipt read against a pin unless the receipt says otherwise, and records each read. */
function source(w: World) {
	const reads: string[] = []
	const src: BirthSource = {
		syncedBlock: async () => PIN,
		blockHash: async () => w.hashes?.shift() ?? AT.hash,
		announcements: async () => [],
		debits: async () => {
			throw new Error("a request read must not query ShieldDebited")
		},
		requests: async () => w.requests,
		payments: async () => w.payments,
		receipt: async (_, txHash, pin) => {
			reads.push(txHash)
			const r = w.receipts[txHash] ?? { success: false, block: Number.POSITIVE_INFINITY, nullifiers: [], paid: [] }
			return pin ? { anchored: "ok", ...r } : r
		},
	}
	return { src, reads }
}

async function scan(w: World) {
	const logs: string[] = []
	const { src, reads } = source(w)
	const admitted = await scanRequests(src, token, intake, AT, (event, txHash, reason) => logs.push(`${event} ${txHash} ${reason}`))
	const facts = admitted.map((a) => [a.label, a.opening, a.payment.txHash, a.payment.payer.toString(), a.payment.amount])
	return { admitted, facts, logs, reads }
}

const fact = (r: Req, payment = r.event.txHash, by = payer, amount = r.event.amount) => [
	r.found.event.label,
	r.found.txHash,
	payment,
	by.toString(),
	amount,
]

describe("a payment request", () => {
	it("is admitted once its opening and its one payment stand, with the payer and amount of the payment's own log", async () => {
		const r = await paid(1n)
		// The pinned block itself is not above the pin.
		r.opening.block = PIN
		const { admitted, facts, logs, reads } = await scan(world(r))
		expect(facts).toEqual([fact(r)])
		expect(admitted.map((a) => a.leaf)).toEqual([aspLeaf(r.found.event.label)])
		expect([logs, reads]).toEqual([[], [r.found.txHash, r.event.txHash]])
		expect(await new BirthReader(source(world(r)).src, [token], intake, () => {}).leaves(AT)).toEqual([aspLeaf(r.found.event.label)])
	})

	it("is refused when its opening reverted, and its payment is not read", async () => {
		const r = await paid(1n)
		r.opening.success = false
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["request_refused 0xa1 reverted"], reads: ["0xa1"] })
	})

	it("is refused when its opening is above the pin", async () => {
		const r = await paid(1n)
		r.opening.block = PIN + 1
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["request_refused 0xa1 above_pin"] })
	})

	it("is refused when its label is not the request label of its secret", async () => {
		const r = await paid(1n)
		r.found.event.label += 1n
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["request_refused 0xa1 label_mismatch"] })
	})

	it("is refused when its opening lacks the request nullifier", async () => {
		const r = await paid(1n)
		r.opening.nullifiers.splice(1, 1)
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["request_refused 0xa1 no_nullifier"] })
	})

	it("is refused when its opening lacks the validity nullifier for the intake the bot serves", async () => {
		const r = await paid(1n)
		r.opening.nullifiers.splice(2, 1)
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["request_refused 0xa1 no_validity"] })
		// One opened for another intake pushed that intake's validity nullifier, not this one's.
		const other = await paid(2n)
		const keyHash = other.found.event.keyHash
		other.opening.nullifiers[2] = await siloedRequestValidity({
			token,
			commitment: other.found.event.commitment,
			keyHash,
			intake: stranger,
		})
		expect(await scan(world(other))).toMatchObject({ admitted: [], logs: ["request_refused 0xa2 no_validity"] })
	})

	it("is refused, logging no raw value, when a field is out of range", async () => {
		const r = await paid(1n)
		const bad = BN254_P + 0x7a6b5c4d3e2f1n
		r.found.event.secret = bad
		const { admitted, logs, reads } = await scan(world(r))
		expect([admitted, logs, reads]).toEqual([[], ["request_refused 0xa1 invalid_fields"], []])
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
		w.requests.push({ event: { ...two.found.event, label, secret }, txHash: "0xa1" })
		// Each of the three is refused; the reader logs the line once.
		expect(await scan(w)).toMatchObject({ admitted: [], logs: Array(3).fill("request_refused 0xa1 duplicate") })
	})

	it("counts a repeated identical event once", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.requests.push({ event: { ...r.found.event }, txHash: r.found.txHash })
		expect(await scan(w)).toMatchObject({ facts: [fact(r)], logs: [] })
	})

	it("takes the payer and amount from the payment's own log when the event endpoint reports others", async () => {
		const r = await paid(1n)
		r.event = { ...r.event, payer: stranger, amount: 999n }
		expect(await scan(world(r))).toMatchObject({ facts: [fact(r, "0xb1", payer, 30n)], logs: [] })
	})

	it("reads and counts once a payment the endpoint reports twice", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.payments.push({ ...r.event })
		expect(await scan(w)).toMatchObject({ facts: [fact(r)], logs: [], reads: ["0xa1", "0xb1"] })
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
		const { facts, logs, reads } = await scan(w)
		expect([facts, logs, reads]).toEqual([[fact(one, "0xb1", payer, 10n), fact(two, "0xb1", payer, 20n)], [], ["0xa1", "0xb1", "0xa2"]])
	})

	it("is refused when its opening's effect is not in its block, and stays pending while its payment's is not", async () => {
		const r = await paid(1n)
		r.opening.anchored = "not_in_block"
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["request_refused 0xa1 not_in_block"] })
		const s = await paid(2n)
		s.payment.anchored = "not_in_block"
		expect(await scan(world(s))).toMatchObject({ admitted: [], logs: ["payment_refused 0xb2 not_in_block"] })
	})

	it("refuses a payment that lacks the completion nullifier or whose block is not the pin's ancestor, and an opening of such a block", async () => {
		const r = await paid(1n)
		r.payment.nullifiers = [0x2n]
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["payment_refused 0xb1 no_completion"] })
		const s = await paid(2n)
		s.payment.anchored = "not_ancestor"
		expect(await scan(world(s))).toMatchObject({ admitted: [], logs: ["payment_refused 0xb2 not_ancestor"] })
		const t = await paid(3n)
		t.opening.anchored = "not_ancestor"
		expect(await scan(world(t))).toMatchObject({ admitted: [], logs: ["request_refused 0xa3 not_ancestor"] })
	})

	it("across a reorg between its opening and payment: throws on a moved pin, waits on a payment above it, and follows the payment that replaced another", async () => {
		const r = await paid(1n)
		const moved = new BirthReader(source({ ...world(r), hashes: ["0x02"] }).src, [token], intake, () => {})
		await expect(moved.leaves(AT)).rejects.toThrow("block 10 changed during the birth scan")

		const above = await paid(2n)
		above.payment.block = PIN + 1
		expect(await scan(world(above))).toMatchObject({ admitted: [], logs: [] })

		// B was pruned back to the mempool and another code holder's B′ landed instead.
		const w = world(r)
		expect((await scan(w)).facts).toEqual([fact(r)])
		const other = AztecAddress.fromBigIntUnsafe(0x0a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829n)
		const replaced = { ...r.payment, paid: [{ commitment: r.event.commitment, payer: other, amount: 40n }] }
		w.receipts["0xb1"] = { success: false, block: Number.POSITIVE_INFINITY, nullifiers: [], paid: [] }
		w.receipts["0xb1p"] = replaced
		w.payments.push({ ...r.event, payer: other, amount: 40n, txHash: "0xb1p" })
		expect(await scan(w)).toMatchObject({ facts: [fact(r, "0xb1p", other, 40n)], logs: [] })
	})

	it("is refused as double_paid when two payments of its commitment stand", async () => {
		const r = await paid(1n)
		const w = world(r)
		w.receipts["0xb9"] = { ...r.payment, paid: [{ commitment: r.event.commitment, payer: stranger, amount: 1n }] }
		w.payments.push({ ...r.event, txHash: "0xb9" })
		expect(await scan(w)).toMatchObject({ admitted: [], logs: ["request_refused 0xa1 double_paid"] })
	})

	it("stays pending while unpaid: no log and no receipt read", async () => {
		const r = await paid(1n)
		expect(await scan({ ...world(r), payments: [] })).toMatchObject({ admitted: [], logs: [], reads: [] })
	})

	it("stays pending when its only payment reverted", async () => {
		const r = await paid(1n)
		r.payment.success = false
		expect(await scan(world(r))).toMatchObject({ admitted: [], logs: ["payment_refused 0xb1 reverted"] })
	})
})
