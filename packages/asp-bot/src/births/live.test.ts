import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { TxExecutionResult } from "@aztec-labs/aztec.js/tx"
import { ARCHIVE_HEIGHT, DomainSeparator } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { computeRootFromSiblingPath, MembershipWitness } from "@aztec-labs/foundation/trees"
import { RevertCode } from "@aztec-labs/stdlib/avm"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeLogTag, computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { PublicLog } from "@aztec-labs/stdlib/logs"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import { BlockHeader, computeTxEffectMembershipWitness, TxEffect, TxHash } from "@aztec-labs/stdlib/tx"
import { labelledTokenArtifact } from "@pp/labelled-token"
import { describe, expect, it, vi } from "vitest"
import { eventMeta } from "./events"
import { liveBirthSource } from "./live"

type Filter = { contractAddress: AztecAddress; txHash?: { toString(): string }; toBlock?: unknown; afterEvent?: unknown }
const node = vi.hoisted(() => ({ pages: [] as { events: unknown[]; nextCursor?: unknown }[], filters: [] as Filter[] }))
vi.mock("@aztec-labs/aztec.js/events", async (importOriginal) => ({
	...(await importOriginal<typeof import("@aztec-labs/aztec.js/events")>()),
	getPublicEvents: async (_node: unknown, _meta: unknown, filter: Filter) => {
		node.filters.push(filter)
		return node.pages.shift()
	},
}))

const token = AztecAddress.fromBigIntUnsafe(0x7001n)
const owner = AztecAddress.fromBigIntUnsafe(0x0a11cen)
const txHash = `0x${"0a".repeat(32)}`

const sourceOver = (o: { wallet?: unknown; node?: unknown }) =>
	liveBirthSource({
		wallet: (o.wallet ?? {}) as never,
		node: (o.node ?? {}) as never,
		intake: owner,
		artifact: labelledTokenArtifact,
		syncedBlock: async () => 7,
		blockHash: async () => "0x07",
	})

/** A token log of `RequestPaid { commitment, payer, amount }`, as the token's public step writes it. */
async function paidLog(from: AztecAddress, commitment: bigint, amount: bigint, event = "RequestPaid") {
	const tag = await computeLogTag((await eventMeta(labelledTokenArtifact, event)).eventSelector.toField(), DomainSeparator.EVENT_LOG_TAG)
	return new PublicLog(from, [tag, new Fr(commitment), owner.toField(), new Fr(amount)])
}

const effectOf = (hash: TxHash, nullifiers: bigint[], logs: PublicLog[] = [], code = RevertCode.OK) =>
	new TxEffect(
		code,
		hash,
		new Fr(1n),
		[],
		nullifiers.map((n) => new Fr(n)),
		[],
		[],
		[],
		logs,
		[],
	)

describe("liveBirthSource", () => {
	it("reads every page of the token's debits in the announcement's own transaction", async () => {
		const debit = (i: number) => ({ event: { birth_id: BigInt(i), owner, amount: 1n } })
		const cursor = { page: 1 }
		node.pages.push({ events: Array.from({ length: 20 }, (_, i) => debit(i)), nextCursor: cursor }, { events: [debit(20)] })
		node.filters.length = 0
		const src = await sourceOver({})
		const debits = await src.debits(token, txHash)
		expect(debits.map((d) => d.birthId)).toEqual(Array.from({ length: 21 }, (_, i) => BigInt(i)))
		expect(node.filters.map((f) => [f.contractAddress.equals(token), f.txHash?.toString(), f.afterEvent])).toEqual([
			[true, txHash, undefined],
			[true, txHash, cursor],
		])
	})

	it("reads announcements through the given block, and maps a receipt's outcome, block and nullifiers", async () => {
		const asked: { toBlock?: unknown; scopes?: unknown }[] = []
		const wallet = {
			getPrivateEvents: async (_meta: unknown, filter: { toBlock: unknown; scopes: unknown }) => {
				asked.push(filter)
				return [{ event: { label: 1n }, metadata: { txHash: { toString: () => txHash } } }]
			},
		}
		const receipts: Record<string, unknown>[] = []
		const options: unknown[] = []
		const getTxReceipt = async (_hash: unknown, o: unknown) => {
			options.push(o)
			return receipts.shift()
		}
		const src = await sourceOver({ wallet, node: { getTxReceipt } })
		expect(await src.announcements(token, 9)).toEqual([{ event: { label: 1n }, txHash }])
		// The wallet's bound is exclusive.
		expect(asked.map((f) => [Number(f.toBlock), f.scopes])).toEqual([[10, [owner]]])

		const hash = TxHash.fromString(txHash)
		receipts.push(
			{ executionResult: TxExecutionResult.SUCCESS, blockNumber: 7, txEffect: effectOf(hash, [0x5n]) },
			{
				executionResult: TxExecutionResult.REVERTED,
				blockNumber: 7,
				txEffect: effectOf(hash, [0x6n], [], RevertCode.REVERTED),
			},
			// The effect the receipt carries decides, whatever its result says.
			{
				executionResult: TxExecutionResult.SUCCESS,
				blockNumber: 7,
				txEffect: effectOf(hash, [0x6n], [], RevertCode.REVERTED),
			},
			{},
		)
		expect(await src.receipt(token, txHash)).toEqual({ success: true, block: 7, nullifiers: [0x5n], paid: [] })
		expect(await src.receipt(token, txHash)).toMatchObject({ success: false, block: 7 })
		expect(await src.receipt(token, txHash)).toMatchObject({ success: false, block: 7 })
		// Not yet in a block, and no effect read.
		expect(await src.receipt(token, txHash)).toEqual({ success: false, block: Number.POSITIVE_INFINITY, nullifiers: [], paid: [] })
		expect(options).toEqual(Array(4).fill({ includeTxEffect: true }))
	})

	it("reads request announcements only through the intake's PXE, which checks each event against its tx, never from logs", async () => {
		const asked: { selector: string; toBlock: number; scopes: unknown }[] = []
		const wallet = {
			getPrivateEvents: async (meta: { eventSelector: { toString(): string } }, f: { toBlock: unknown; scopes: unknown }) => {
				asked.push({ selector: meta.eventSelector.toString(), toBlock: Number(f.toBlock), scopes: f.scopes })
				return [
					{ event: { label: 1n, secret: 2n, key_hash: 3n, commitment: 4n }, metadata: { txHash: { toString: () => txHash } } },
				]
			},
		}
		// A node that would hand out a forged log if anything asked it for one.
		const forging = new Proxy({}, { get: (_, method) => () => Promise.reject(new Error(`node.${String(method)} was read`)) })
		const src = await sourceOver({ wallet, node: forging })
		expect(await src.requests(token, 9)).toEqual([{ event: { label: 1n, secret: 2n, keyHash: 3n, commitment: 4n }, txHash }])
		const selector = (await eventMeta(labelledTokenArtifact, "RequestAnnouncement")).eventSelector.toString()
		expect(asked).toEqual([{ selector, toBlock: 10, scopes: [owner] }])
	})

	it("pages the token's RequestPaid events through the pin, and takes a receipt's payments only from its own effect's token logs", async () => {
		const cursor = { page: 1 }
		const event = (i: number) => ({
			event: { commitment: BigInt(i), payer: owner, amount: 2n },
			metadata: { txHash: { toString: () => txHash }, l2BlockNumber: 6 },
		})
		node.pages.push({ events: Array.from({ length: 20 }, (_, i) => event(i)), nextCursor: cursor }, { events: [event(20)] })
		node.filters.length = 0
		const hash = TxHash.fromString(txHash)
		const stranger = AztecAddress.fromBigIntUnsafe(0x0e02n)
		const logs = [
			await paidLog(token, 0xc1n, 30n),
			await paidLog(token, 0xc2n, 40n),
			// The same tag from another contract, and another of the token's events.
			await paidLog(stranger, 0xc3n, 50n),
			await paidLog(token, 0xc4n, 60n, "ShieldDebited"),
		]
		const receipt = { executionResult: TxExecutionResult.SUCCESS, blockNumber: 6, txEffect: effectOf(hash, [0x5n], logs) }
		const src = await sourceOver({ node: { getTxReceipt: async () => receipt } })
		const payments = await src.payments(token, 9)
		expect(payments).toHaveLength(21)
		expect(payments[20]).toEqual({ commitment: 20n, payer: owner, amount: 2n, txHash, block: 6 })
		expect(node.filters.map((f) => [f.contractAddress.equals(token), Number(f.toBlock), f.afterEvent])).toEqual([
			[true, 10, undefined],
			[true, 10, cursor],
		])
		const paid = (await src.receipt(token, txHash)).paid
		expect(paid.map((p) => [p.commitment, p.payer.toString(), p.amount])).toEqual([
			[0xc1n, owner.toString(), 30n],
			[0xc2n, owner.toString(), 40n],
		])
	})

	it("anchors a receipt only when its effect is in its block and that block is the pin or in the pin's archive", async () => {
		const [hash, otherHash] = [TxHash.random(), TxHash.random()]
		const effect = effectOf(hash, [0x5n], [await paidLog(token, 0xc1n, 30n)])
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
		let witness = new MembershipWitness(ARCHIVE_HEIGHT, 5n, siblings as never)
		const reads: string[] = []
		const chain = (r: Record<string, unknown>) => ({
			getTxReceipt: async () => ({
				executionResult: TxExecutionResult.SUCCESS,
				txHash: hash,
				blockNumber: 5,
				blockHash: fiveHash,
				...r,
			}),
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
				return h.equals(hash) ? { blockNumber: 5, ...inFive } : { blockNumber: 10, ...inTen }
			},
		})
		const anchored = async (r: Record<string, unknown>, asked = hash) =>
			(await (await sourceOver({ node: chain(r) })).receipt(token, asked.toString(), pin)).anchored

		expect(await anchored({ txEffect: effect })).toBe("ok")
		// At the pin itself, which is not in its own `lastArchive`.
		const atPin = { txHash: otherHash, txEffect: atTen, blockNumber: 10, blockHash: BlockHash.fromString(pin.hash) }
		expect(await anchored(atPin, otherHash)).toBe("ok")
		// An effect the block does not hold, or another tx's effect from the same block.
		expect(await anchored({ txEffect: effectOf(hash, [0x5n, 0x6n], effect.publicLogs) })).toBe("not_in_block")
		expect(await anchored({ txEffect: other })).toBe("not_in_block")
		// A header that does not hash to the block's hash, and a block the pin's archive does not hold.
		headers.set(fiveHash.toString(), BlockHeader.random({ blockNumber: BlockNumber(5), txEffectsTreeRoot: inFive.root }))
		expect(await anchored({ txEffect: effect })).toBe("not_ancestor")
		headers.set(fiveHash.toString(), five)
		witness = new MembershipWitness(ARCHIVE_HEIGHT, 5n, [Fr.random(), ...siblings.slice(1)] as never)
		expect(await anchored({ txEffect: effect })).toBe("not_ancestor")
		// Above the pin: nothing to prove, and no witness read.
		reads.length = 0
		expect(await anchored({ txEffect: effect, blockNumber: 11 })).toBe("not_ancestor")
		expect(reads).toEqual([])
		// Read with no pin, a receipt carries no anchoring and costs no witness.
		expect(await (await sourceOver({ node: chain({ txEffect: effect }) })).receipt(token, hash.toString())).not.toHaveProperty(
			"anchored",
		)
		expect(reads).toEqual([])
	})
})
