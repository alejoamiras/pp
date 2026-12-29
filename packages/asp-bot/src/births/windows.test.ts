import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf } from "@pp/bridge-spec"
import { siloedRequestCompletion, siloedRequestEphemeralNullifier } from "@pp/bridge-spec/birth"
import { describe, expect, it } from "vitest"
import type { PaidLog, Receipt, RequestPaid } from "./check"
import { type BirthPin, type BirthSource, BirthReader } from "./reader"

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
// Wide values: a short one would turn up by chance inside the hashes the leak check searches.
const intake = AztecAddress.fromBigIntUnsafe(0x0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8fn)
const payer = AztecAddress.fromBigIntUnsafe(0x2f3e4d5c6b7a8998a7b6c5d4e3f201122334455667788990aabbccddeeff0011n)
const PIN: BirthPin = { number: 10, hash: "0x0a" }
const hashOf = (block: number) => `0x${block.toString(16).padStart(2, "0")}`
const labelOf = (ephX: bigint) => ephX ^ 0x1abe1n

/** Request `n` paid alone in block `block`. */
async function paid(n: bigint, block: number) {
	const [commitment, ephX] = [0xc0c0n, 0xe9e9n].map((tag) => (tag << 236n) + n) as [bigint, bigint]
	const log: PaidLog = { commitment, payer, amount: 30n, ephX, intake }
	const nullifiers = [0x2n, await siloedRequestCompletion({ token, commitment }), await siloedRequestEphemeralNullifier({ token, ephX })]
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
	return { event, receipt, leaf: aspLeaf(labelOf(ephX)) }
}

/**
 * A node that answers at most `size` payments a window and, as a full window must, ends it at the last block it
 * holds whole. `asked` records where each window starts.
 */
function windowed(payments: Awaited<ReturnType<typeof paid>>[], size: number) {
	const asked: number[] = []
	const src: BirthSource = {
		syncedBlock: async () => PIN.number,
		blockHash: async (n) => hashOf(n),
		announcements: async () => [],
		requestLabel: async (_, ephX) => labelOf(ephX),
		payments: async (_, from, pin) => {
			asked.push(from)
			const found = payments.map((p) => p.event).filter((p) => p.block >= from && p.block <= pin.number)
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
	return { src, asked }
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
})
