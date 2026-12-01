import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { type EventCursor, getPublicEvents } from "@aztec-labs/aztec.js/events"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { TxExecutionResult, TxHash } from "@aztec-labs/aztec.js/tx"
import type { PublicEvent, Wallet } from "@aztec-labs/aztec.js/wallet"
import { DomainSeparator } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { computeRootFromSiblingPath } from "@aztec-labs/foundation/trees"
import { type ContractArtifact, decodeFromAbi, type EventMetadataDefinition } from "@aztec-labs/stdlib/abi"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeLogTag, computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { type BlockHeader, type TxEffect, type TxReceipt, verifyTxEffectMembershipWitness } from "@aztec-labs/stdlib/tx"
import type { Anchoring, BirthAnnouncement, PaidLog, Receipt, RequestPaid, ShieldDebited } from "./check"
import { eventMeta } from "./events"
import type { BirthPin, BirthSource } from "./reader"

type RawDebit = { birth_id: bigint; owner: AztecAddress; amount: bigint }
type RawRequest = { label: bigint; secret: bigint; key_hash: bigint; commitment: bigint }

/** Every page of `meta` events `token` emitted that `filter` selects; a page holds at most 20. */
async function allPublicEvents<T>(
	node: AztecNode,
	meta: EventMetadataDefinition,
	filter: { contractAddress: AztecAddress; txHash?: TxHash; toBlock?: BlockNumber },
): Promise<PublicEvent<T>[]> {
	const out: PublicEvent<T>[] = []
	let afterEvent: EventCursor | undefined
	do {
		const page = await getPublicEvents<T>(node, meta, { ...filter, afterEvent })
		out.push(...page.events)
		afterEvent = page.nextCursor
	} while (afterEvent)
	return out
}

const archiveHash = async (l: Buffer, r: Buffer) => (await computeMerkleHash(Fr.fromBuffer(l), Fr.fromBuffer(r))).toBuffer()

/**
 * Proves a request's transaction against a pin with the node's witnesses and checks each one itself: its
 * block is the pin or in the pin's archive, and its effect, nullifiers and logs included, is a leaf of that
 * block's tx-effects tree.
 */
function anchorer(node: AztecNode) {
	/** The header of the block hashed `hash`, refused unless it hashes to it. */
	const headerOf = async (hash: BlockHash): Promise<BlockHeader | undefined> => {
		const data = await node.getBlockData({ hash })
		return data && (await data.header.hash()).equals(hash) ? data.header : undefined
	}
	let pinned: { pin: BirthPin; header: Promise<BlockHeader> } | undefined
	const pinHeader = (pin: BirthPin) => {
		if (pinned?.pin.hash !== pin.hash || pinned.pin.number !== pin.number) {
			const header = headerOf(BlockHash.fromString(pin.hash)).then((h) => {
				if (h?.getBlockNumber() !== pin.number) throw new Error(`node: no header for the pinned block ${pin.number}`)
				return h
			})
			// A failed read is not kept: the local network can hold one pin for many scans.
			header.catch(() => {
				if (pinned?.header === header) pinned = undefined
			})
			pinned = { pin, header }
		}
		return pinned.header
	}
	const ancestor = async (pin: BirthPin, hash: BlockHash): Promise<BlockHeader | undefined> => {
		const top = await pinHeader(pin)
		if (hash.equals(BlockHash.fromString(pin.hash))) return top
		// Against the pin's `lastArchive`: the archive just before the pin itself.
		const w = await node.getBlockHashMembershipWitness({ hash: BlockHash.fromString(pin.hash) }, hash)
		if (!w) return undefined
		const path = w.siblingPath.map((s) => s.toBuffer())
		const root = await computeRootFromSiblingPath(hash.toBuffer(), path, Number(w.leafIndex), archiveHash)
		return Fr.fromBuffer(root).equals(top.lastArchive.root) ? headerOf(hash) : undefined
	}
	/** Whether tx `asked`, which the node's receipt `r` says is in a block with `effect`, stands as of `pin`. */
	return async (pin: BirthPin, asked: TxHash, r: TxReceipt): Promise<Anchoring> => {
		const effect = r.txEffect
		if (!effect || !r.blockHash || r.blockNumber === undefined || r.blockNumber > pin.number) return "not_ancestor"
		const header = await ancestor(pin, r.blockHash)
		if (header?.getBlockNumber() !== r.blockNumber) return "not_ancestor"
		// The leaf binds the effect's own tx hash: another tx's effect from the same block must not stand in.
		if (!effect.txHash.equals(asked)) return "not_in_block"
		const w = await node.getTxEffectMembershipWitness(asked)
		if (w?.blockNumber !== r.blockNumber) return "not_in_block"
		const leaf = await effect.computeTxEffectsTreeLeaf()
		return (await verifyTxEffectMembershipWitness(leaf, w, header.txEffectsTreeRoot)) ? "ok" : "not_in_block"
	}
}

/**
 * The intake's births through the bot's PXE, which holds the intake's keys and the tokens'
 * instances, and through the node. `syncedBlock` must sync that same PXE. Request announcements come
 * only from the PXE, which checks each event's commitment against its own transaction; a log the bot
 * decoded itself would carry no such check.
 */
export async function liveBirthSource(o: {
	wallet: Wallet
	node: AztecNode
	intake: AztecAddress
	artifact: ContractArtifact
	syncedBlock(): Promise<number>
	blockHash(number: number): Promise<string>
}): Promise<BirthSource> {
	const names = ["BirthAnnouncement", "ShieldDebited", "RequestAnnouncement", "RequestPaid"]
	const [announced, debited, requested, paid] = (await Promise.all(names.map((n) => eventMeta(o.artifact, n)))) as [
		EventMetadataDefinition,
		EventMetadataDefinition,
		EventMetadataDefinition,
		EventMetadataDefinition,
	]
	const paidTag = await computeLogTag(paid.eventSelector.toField(), DomainSeparator.EVENT_LOG_TAG)
	const anchor = anchorer(o.node)
	/** `token`'s `RequestPaid` logs in `effect`, decoded from the effect itself; each field of the event is one log field. */
	const paidLogs = (token: AztecAddress, effect: TxEffect): PaidLog[] =>
		effect.publicLogs
			.filter(
				(l) => l.contractAddress.equals(token) && l.fields[0]?.equals(paidTag) && l.fields.length === 1 + paid.fieldNames.length,
			)
			.map((l) => decodeFromAbi(paid.abiType, l.fields.slice(1)) as PaidLog)
	// Exclusive.
	const through = (toBlock: number) => BlockNumber(toBlock + 1)
	return {
		syncedBlock: o.syncedBlock,
		blockHash: o.blockHash,
		async announcements(token, toBlock) {
			const filter = { contractAddress: token, scopes: [o.intake], toBlock: through(toBlock) }
			const found = await o.wallet.getPrivateEvents<BirthAnnouncement>(announced, filter)
			return found.map((f) => ({ event: f.event, txHash: f.metadata.txHash.toString() }))
		},
		async requests(token, toBlock) {
			const filter = { contractAddress: token, scopes: [o.intake], toBlock: through(toBlock) }
			const found = await o.wallet.getPrivateEvents<RawRequest>(requested, filter)
			return found.map(({ event: e, metadata }) => ({
				event: { label: e.label, secret: e.secret, keyHash: e.key_hash, commitment: e.commitment },
				txHash: metadata.txHash.toString(),
			}))
		},
		async debits(token, txHash): Promise<ShieldDebited[]> {
			const found = await allPublicEvents<RawDebit>(o.node, debited, { contractAddress: token, txHash: TxHash.fromString(txHash) })
			return found.map(({ event: e }) => ({ birthId: e.birth_id, owner: e.owner, amount: e.amount }))
		},
		async payments(token, toBlock): Promise<RequestPaid[]> {
			const found = await allPublicEvents<PaidLog>(o.node, paid, { contractAddress: token, toBlock: through(toBlock) })
			return found.map(({ event: e, metadata }) => ({
				...e,
				txHash: metadata.txHash.toString(),
				block: Number(metadata.l2BlockNumber),
			}))
		},
		async receipt(token, txHash, pin): Promise<Receipt> {
			const asked = TxHash.fromString(txHash)
			const r = await o.node.getTxReceipt(asked, { includeTxEffect: true })
			const effect = r.txEffect
			const receipt: Receipt = {
				success: r.executionResult === TxExecutionResult.SUCCESS && effect?.revertCode.isOK() === true,
				block: r.blockNumber ?? Number.POSITIVE_INFINITY,
				nullifiers: (effect?.nullifiers ?? []).map((n) => n.toBigInt()),
				paid: effect ? paidLogs(token, effect) : [],
			}
			return pin ? { ...receipt, anchored: await anchor(pin, asked, r) } : receipt
		},
	}
}
