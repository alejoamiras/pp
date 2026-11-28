/**
 * What a sent transaction did, read from the stack's own node rather than the recorder in front of it,
 * so the reads never enter the wallet's record.
 */
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { type AztecNode, createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { ProtocolContractAddress } from "@aztec-labs/aztec.js/protocol"
import { getFeeJuiceBalance } from "@aztec-labs/aztec.js/utils"
import { computeFeePayerBalanceLeafSlot, computeFeePayerBalanceStorageSlot } from "@aztec-labs/protocol-contracts/fee-juice"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { type TxEffect, TxExecutionResult, TxHash } from "@aztec-labs/stdlib/tx"
import { sponsoredFpcAddress } from "@pp/bridge-core"

export interface SentTx {
	hash: string
	succeeded: boolean
	block: number
	fee: bigint
	nullifiers: string[]
}

export interface Sponsorship {
	/**
	 * The SponsoredFPC's Fee Juice balance as the transaction found it: the last write to it by an earlier
	 * transaction of the same block, else its value at the block before.
	 */
	before: bigint
	/** What the transaction's effect wrote to that balance's leaf; `undefined` when it wrote none. */
	written: bigint | undefined
	fee: bigint
}

export interface Chain {
	node: AztecNode
	sentTx(hash: string): Promise<SentTx>
	hasWitness(nullifier: string): Promise<boolean>
	feeJuice(address: string): Promise<bigint>
	sponsorFeeJuice(): Promise<bigint>
	sponsorship(tx: SentTx): Promise<Sponsorship>
}

export const chainAt = (nodeUrl: string): Chain => chainOf(createAztecNodeClient(nodeUrl))

export function chainOf(node: AztecNode): Chain {
	const effectOf = async (hash: string) => {
		const effect = await node.getTxEffect(TxHash.fromString(hash))
		if (!effect) throw new Error(`chain: the node has no effect for ${hash}`)
		return effect
	}
	return {
		node,
		async sentTx(hash) {
			const receipt = await node.getTxReceipt(TxHash.fromString(hash))
			const { data, l2BlockNumber } = await effectOf(hash)
			return {
				hash,
				succeeded: receipt.executionResult === TxExecutionResult.SUCCESS,
				block: Number(l2BlockNumber),
				fee: data.transactionFee.toBigInt(),
				nullifiers: data.nullifiers.map((n) => n.toString()),
			}
		},
		async hasWitness(nullifier) {
			return (await node.getNullifierMembershipWitness("latest", Fr.fromString(nullifier))) !== undefined
		},
		feeJuice: (address) => getFeeJuiceBalance(AztecAddress.fromStringUnsafe(address), node),
		sponsorFeeJuice: async () => getFeeJuiceBalance(await sponsoredFpcAddress(), node),
		async sponsorship(tx) {
			const fpc = await sponsoredFpcAddress()
			const leaf = await computeFeePayerBalanceLeafSlot(fpc)
			const writeOf = (e: TxEffect) => e.publicDataWrites.find((w) => w.leafSlot.equals(leaf))?.value.toBigInt()
			const { data, txIndexInBlock } = await effectOf(tx.hash)
			const effects = (await node.getBlock(BlockNumber(tx.block), { includeTransactions: true }))?.body.txEffects ?? []
			if (!effects[txIndexInBlock]?.txHash.equals(data.txHash))
				throw new Error(`chain: block ${tx.block} does not hold ${tx.hash} at index ${txIndexInBlock}`)
			// A transaction ahead of this one in its block that paid through the same contract (the ASP bot's
			// posts do) has already drawn on the balance, so the previous block's value would be too high.
			const earlier = effects
				.slice(0, txIndexInBlock)
				.flatMap((e) => writeOf(e) ?? [])
				.at(-1)
			const slot = await computeFeePayerBalanceStorageSlot(fpc)
			const before =
				earlier ?? (await node.getPublicStorageAt(BlockNumber(tx.block - 1), ProtocolContractAddress.FeeJuice, slot)).toBigInt()
			return { before, written: writeOf(data), fee: tx.fee }
		},
	}
}
