import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { computeFeePayerBalanceLeafSlot } from "@aztec-labs/protocol-contracts/fee-juice"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { PublicDataWrite } from "@aztec-labs/stdlib/avm"
import { TxExecutionResult, TxHash } from "@aztec-labs/stdlib/tx"
import { sponsoredFpcAddress } from "@pp/bridge-core"
import { describe, expect, it } from "vitest"
import { chainOf } from "./chain"

const START = 1_000_000n
const BLOCK = 7

/** A node holding one block of sponsored transactions, in order, each `[hash, fee]`. */
async function nodeWith(txs: [string, bigint][]): Promise<AztecNode> {
	const leaf = await computeFeePayerBalanceLeafSlot(await sponsoredFpcAddress())
	let balance = START
	const effects = txs.map(([hash, fee]) => {
		balance -= fee
		return {
			txHash: TxHash.fromString(hash),
			transactionFee: new Fr(fee),
			nullifiers: [],
			publicDataWrites: [new PublicDataWrite(leaf, new Fr(balance))],
		}
	})
	const at = (hash: string) => effects.findIndex((e) => e.txHash.toString() === hash)
	const node = {
		getTxReceipt: async () => ({ executionResult: TxExecutionResult.SUCCESS }),
		getTxEffect: async (h: TxHash) => ({
			data: effects[at(h.toString())],
			l2BlockNumber: BlockNumber(BLOCK),
			txIndexInBlock: at(h.toString()),
		}),
		getBlock: async (n: number) => (n === BLOCK ? { number: BlockNumber(BLOCK), body: { txEffects: effects } } : undefined),
		getPublicStorageAt: async (n: number) => new Fr(n === BLOCK - 1 ? START : 0n),
	}
	return node as unknown as AztecNode
}

const hash = (byte: string) => `0x${byte.repeat(32)}`

describe("sponsorship", () => {
	it("reads the sponsor's balance as the transaction found it, after earlier sponsored ones in its block", async () => {
		const ours = hash("0a")
		const oursLast: [string, bigint][] = [
			[hash("0b"), 300n],
			[hash("0c"), 200n],
			[ours, 500n],
		]
		for (const order of [oursLast, [...oursLast].reverse()]) {
			const chain = chainOf(await nodeWith(order))
			const s = await chain.sponsorship(await chain.sentTx(ours))
			expect(s.written, `in block order ${order.map(([h]) => h.slice(0, 4))}`).toBe(s.before - s.fee)
		}
	})
})
