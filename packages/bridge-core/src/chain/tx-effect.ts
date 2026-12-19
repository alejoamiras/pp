import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { computeRootFromSiblingPath } from "@aztec-labs/foundation/trees"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { type BlockHeader, type TxHash, type TxReceipt, verifyTxEffectMembershipWitness } from "@aztec-labs/stdlib/tx"

/** The block a read is anchored at. */
export type EffectPin = { number: number; hash: string }

/**
 * Whether a transaction's effect stands as of a pin: `not_ancestor` when its block is not the pin or in the pin's
 * archive by headers that hash to their blocks, `not_in_block` when the effect is not that block's leaf for it.
 */
export type Anchoring = "ok" | "not_ancestor" | "not_in_block"

export type EffectNode = Pick<AztecNode, "getBlockData" | "getBlockHashMembershipWitness" | "getTxEffectMembershipWitness">

/** Whether `h` is the hash `tx`, compared without case. */
export const namesTx = (h: { toString(): string } | undefined, tx: string): boolean => h?.toString().toLowerCase() === tx.toLowerCase()

/** The node's receipt for `tx` with its effect, when it has one; `undefined` when the receipt, or its effect, names another transaction. */
export async function receiptFor(node: Pick<AztecNode, "getTxReceipt">, tx: TxHash): Promise<TxReceipt | undefined> {
	const r = await node.getTxReceipt(tx, { includeTxEffect: true })
	const asked = tx.toString()
	return namesTx(r.txHash, asked) && (!r.txEffect || namesTx(r.txEffect.txHash, asked)) ? r : undefined
}

/** The node gave no header hashing to the pinned block's hash at its number. */
export class PinHeaderMissingError extends Error {
	constructor(readonly pin: number) {
		super(`node: no header for the pinned block ${pin}`)
		this.name = "PinHeaderMissingError"
	}
}

export type EffectAnchorer = ReturnType<typeof effectAnchorer>

const archiveHash = async (l: Buffer, r: Buffer) => (await computeMerkleHash(Fr.fromBuffer(l), Fr.fromBuffer(r))).toBuffer()

/**
 * Proves blocks and transactions against a pin with the node's witnesses and checks each one itself: a block is the
 * pin or in the pin's archive, and a transaction's effect, nullifiers, logs and L2→L1 messages included, is a leaf of
 * its block's tx-effects tree. One instance keeps the last pin's header, so a listing at one pin reads it once.
 */
export function effectAnchorer(node: EffectNode) {
	/** The header of the block hashed `hash`, refused unless it hashes to it. */
	const headerOf = async (hash: BlockHash): Promise<BlockHeader | undefined> => {
		const data = await node.getBlockData({ hash })
		return data && (await data.header.hash()).equals(hash) ? data.header : undefined
	}
	// Keyed by value: a caller may change a pin object in place between reads.
	let pinned: (EffectPin & { header: Promise<BlockHeader> }) | undefined
	const pinHeader = ({ number, hash }: EffectPin) => {
		if (pinned?.hash !== hash || pinned.number !== number) {
			const header = headerOf(BlockHash.fromString(hash)).then((h) => {
				if (h?.getBlockNumber() !== number) throw new PinHeaderMissingError(number)
				return h
			})
			// A failed read is not kept: a long-lived instance can hold one pin for many reads.
			header.catch(() => {
				if (pinned?.header === header) pinned = undefined
			})
			pinned = { number, hash, header }
		}
		return pinned.header
	}
	/**
	 * The verified header of block `hash` when it is the pin or in the pin's archive; `absent` when the node gives no
	 * witness that folds to the pin's archive, `headerless` when it does but has no header for it.
	 * @throws PinHeaderMissingError when the node has no header for the pin itself
	 */
	const ancestor = async ({ ...pin }: EffectPin, hash: BlockHash): Promise<BlockHeader | "absent" | "headerless"> => {
		const top = await pinHeader(pin)
		const pinHash = BlockHash.fromString(pin.hash)
		if (hash.equals(pinHash)) return top
		// Against the pin's `lastArchive`: the archive just before the pin itself.
		const w = await node.getBlockHashMembershipWitness({ hash: pinHash }, hash)
		if (!w) return "absent"
		const path = w.siblingPath.map((s) => s.toBuffer())
		const root = await computeRootFromSiblingPath(hash.toBuffer(), path, Number(w.leafIndex), archiveHash)
		if (!Fr.fromBuffer(root).equals(top.lastArchive.root)) return "absent"
		return (await headerOf(hash)) ?? "headerless"
	}
	/**
	 * Whether tx `asked`, which the node's receipt `r` says is in a block with `r.txEffect`, stands as of `pin`.
	 * @throws PinHeaderMissingError when the node has no header for the pin itself
	 */
	const anchored = async ({ ...pin }: EffectPin, asked: TxHash, r: TxReceipt): Promise<Anchoring> => {
		const effect = r.txEffect
		if (!effect || !r.blockHash || r.blockNumber === undefined || r.blockNumber > pin.number) return "not_ancestor"
		const header = await ancestor(pin, r.blockHash)
		if (typeof header === "string" || header.getBlockNumber() !== r.blockNumber) return "not_ancestor"
		// The leaf binds the effect's own tx hash: another tx's effect from the same block must not stand in.
		if (!effect.txHash.equals(asked)) return "not_in_block"
		const w = await node.getTxEffectMembershipWitness(asked)
		if (w?.blockNumber !== r.blockNumber) return "not_in_block"
		const leaf = await effect.computeTxEffectsTreeLeaf()
		return (await verifyTxEffectMembershipWitness(leaf, w, header.txEffectsTreeRoot)) ? "ok" : "not_in_block"
	}
	return { ancestor, anchored }
}
