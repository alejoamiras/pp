import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { computeRootFromSiblingPath, MembershipWitness } from "@aztec-labs/foundation/trees"
import { RevertCode } from "@aztec-labs/stdlib/avm"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import { BlockHeader, computeTxEffectMembershipWitness, TxEffect, TxHash, type TxReceipt } from "@aztec-labs/stdlib/tx"
import { describe, expect, it } from "vitest"
import { type EffectNode, effectAnchorer, PinHeaderMissingError } from "./tx-effect"

const effectOf = (hash: TxHash, nullifiers: bigint[], messages: bigint[] = []) =>
	new TxEffect(
		RevertCode.OK,
		hash,
		new Fr(1n),
		[],
		nullifiers.map((n) => new Fr(n)),
		messages.map((m) => new Fr(m)),
		[],
		[],
		[],
		[],
	)

describe("effectAnchorer", () => {
	it("anchors a receipt only through the pin's archive, headers that hash to their blocks and the block's own leaf", async () => {
		const [hash, otherHash] = [TxHash.random(), TxHash.random()]
		const effect = effectOf(hash, [0x5n], [0xe1n])
		const other = effectOf(otherHash, [0x9n])
		const inFive = await computeTxEffectMembershipWitness([effect, other], 0)
		const five = BlockHeader.random({ blockNumber: BlockNumber(5), txEffectsTreeRoot: inFive.root })
		const fiveHash = await five.hash()
		const siblings = Array.from({ length: ARCHIVE_HEIGHT }, () => Fr.random())
		const merkle = async (l: Buffer, r: Buffer) => (await computeMerkleHash(Fr.fromBuffer(l), Fr.fromBuffer(r))).toBuffer()
		const archive = Fr.fromBuffer(
			await computeRootFromSiblingPath(
				fiveHash.toBuffer(),
				siblings.map((s) => s.toBuffer()),
				5,
				merkle,
			),
		)
		const atTen = effectOf(otherHash, [0x7n])
		const inTen = await computeTxEffectMembershipWitness([atTen], 0)
		const ten = BlockHeader.random({
			blockNumber: BlockNumber(10),
			lastArchive: new AppendOnlyTreeSnapshot(archive, 10 as never),
			txEffectsTreeRoot: inTen.root,
		})
		const pin = { number: 10, hash: (await ten.hash()).toString() }
		const headers = new Map<string, BlockHeader>([
			[fiveHash.toString(), five],
			[pin.hash, ten],
		])
		let witness: MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined = new MembershipWitness(ARCHIVE_HEIGHT, 5n, siblings as never)
		let effectWitness: (typeof inFive & { blockNumber: number }) | undefined
		const reads: string[] = []
		const node = {
			getBlockData: async ({ hash: h }: { hash: BlockHash }) => {
				reads.push("header")
				const header = headers.get(h.toString())
				return header && { header }
			},
			getBlockHashMembershipWitness: async (_: unknown, h: BlockHash) => {
				reads.push("archive")
				return h.equals(fiveHash) ? witness : undefined
			},
			getTxEffectMembershipWitness: async (h: TxHash) => {
				reads.push("effect")
				return effectWitness ?? (h.equals(hash) ? { blockNumber: 5, ...inFive } : { blockNumber: 10, ...inTen })
			},
		} as unknown as EffectNode
		const receipt = (r: Record<string, unknown>) =>
			({ txHash: hash, blockNumber: 5, blockHash: fiveHash, ...r }) as unknown as TxReceipt
		const { anchored } = effectAnchorer(node)
		const at = (r: Record<string, unknown>, asked = hash) => anchored(pin, asked, receipt(r))

		expect(await at({ txEffect: effect })).toBe("ok")
		// At the pin itself, which is not in its own `lastArchive`.
		expect(
			await at({ txHash: otherHash, txEffect: atTen, blockNumber: 10, blockHash: BlockHash.fromString(pin.hash) }, otherHash),
		).toBe("ok")
		// A block of that hash at another height is not that block.
		expect(await at({ txEffect: effect, blockNumber: 4 })).toBe("not_ancestor")
		// An effect the block does not hold, such as one with another message, or another tx's effect from the same block.
		expect(await at({ txEffect: effectOf(hash, [0x5n], [0xe2n]) })).toBe("not_in_block")
		expect(await at({ txEffect: other })).toBe("not_in_block")
		// Another tx's effect with that tx's own witness, which verifies: only the effect's own hash refuses it.
		effectWitness = { blockNumber: 5, ...(await computeTxEffectMembershipWitness([effect, other], 1)) }
		expect(await at({ txEffect: other })).toBe("not_in_block")
		effectWitness = undefined
		// A header that does not hash to the block's hash.
		headers.set(fiveHash.toString(), BlockHeader.random({ blockNumber: BlockNumber(5), txEffectsTreeRoot: inFive.root }))
		expect(await at({ txEffect: effect })).toBe("not_ancestor")
		headers.set(fiveHash.toString(), five)
		// A witness that does not fold to the pin's archive proves nothing.
		witness = new MembershipWitness(ARCHIVE_HEIGHT, 5n, [Fr.random(), ...siblings.slice(1)] as never)
		expect(await at({ txEffect: effect })).toBe("not_ancestor")
		witness = undefined
		expect(await at({ txEffect: effect })).toBe("not_ancestor")
		// Above the pin, or without an effect: nothing to prove, and no read.
		reads.length = 0
		expect(await at({ txEffect: effect, blockNumber: 11 })).toBe("not_ancestor")
		expect(await at({})).toBe("not_ancestor")
		expect(reads).toEqual([])
		// A pin the node has no header for is refused outright, and the failed read is not kept.
		headers.delete(pin.hash)
		witness = new MembershipWitness(ARCHIVE_HEIGHT, 5n, siblings as never)
		const fresh = effectAnchorer(node)
		await expect(fresh.anchored(pin, hash, receipt({ txEffect: effect }))).rejects.toBeInstanceOf(PinHeaderMissingError)
		headers.set(pin.hash, ten)
		expect(await fresh.anchored(pin, hash, receipt({ txEffect: effect }))).toBe("ok")
		// A header that hashes to the pin's hash at another height is not the pin's.
		await expect(
			effectAnchorer(node).anchored({ number: 9, hash: pin.hash }, hash, receipt({ txEffect: effect })),
		).rejects.toBeInstanceOf(PinHeaderMissingError)
		// A pin object changed in place names another pin, whose header is read anew.
		const moving = { ...pin }
		const reused = effectAnchorer(node)
		const atTenItself = { txHash: otherHash, txEffect: atTen, blockNumber: 10, blockHash: BlockHash.fromString(pin.hash) }
		expect(await reused.anchored(moving, otherHash, receipt(atTenItself))).toBe("ok")
		Object.assign(moving, { number: 5, hash: fiveHash.toString() })
		expect(await reused.anchored(moving, hash, receipt({ txEffect: effect }))).toBe("ok")
	})
})
