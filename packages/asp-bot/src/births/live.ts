import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { TxExecutionResult, TxHash } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { DomainSeparator } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { computeRootFromSiblingPath } from "@aztec-labs/foundation/trees"
import { type ContractArtifact, decodeFromAbi, type EventMetadataDefinition } from "@aztec-labs/stdlib/abi"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeLogTag, computeMerkleHash } from "@aztec-labs/stdlib/hash"
import { type LogCursor, type LogResult, Tag } from "@aztec-labs/stdlib/logs"
import { type BlockHeader, type TxEffect, type TxReceipt, verifyTxEffectMembershipWitness } from "@aztec-labs/stdlib/tx"
import type { Anchoring, BirthAnnouncement, PaidLog, Receipt, RequestPaid, ShieldDebited } from "./check"
import { BN254_P } from "@pp/bridge-spec"
import { eventMeta } from "./events"
import { allPages } from "./pages"
import type { BirthPin, BirthSource } from "./source"
import { fixed } from "../error-text"

type RawDebit = { birth_id: bigint; owner: AztecAddress; amount: bigint }
type RawPaid = { commitment: bigint; payer: AztecAddress; amount: bigint; eph_x: bigint; intake: AztecAddress }

const paidLog = (r: RawPaid): PaidLog => ({ commitment: r.commitment, payer: r.payer, amount: r.amount, ephX: r.eph_x, intake: r.intake })

const archiveHash = async (l: Buffer, r: Buffer) => (await computeMerkleHash(Fr.fromBuffer(l), Fr.fromBuffer(r))).toBuffer()

/**
 * Proves blocks and transactions against a pin with the node's witnesses and checks each one itself: a block is
 * the pin or in the pin's archive, and a transaction's effect, nullifiers and logs included, is a leaf of its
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
				if (h?.getBlockNumber() !== pin.number) throw fixed(new Error(`node: no header for the pinned block ${pin.number}`))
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
	/**
	 * The verified header of block `hash` when it is the pin or in the pin's archive; `absent` when the node
	 * gives no witness that folds to the pin's archive, `headerless` when it does but has no header for it.
	 */
	const ancestor = async (pin: BirthPin, hash: BlockHash): Promise<BlockHeader | "absent" | "headerless"> => {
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
	/** Whether tx `asked`, which the node's receipt `r` says is in a block with `effect`, stands as of `pin`. */
	const anchored = async (pin: BirthPin, asked: TxHash, r: TxReceipt): Promise<Anchoring> => {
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

/**
 * The intake's births through the bot's PXE, which holds the intake's keys and the tokens' instances,
 * and through the node. `syncedBlock` must sync that same PXE. A request announces nothing: its label
 * comes from the token's `request_label_of`, which the PXE runs as the intake, so the intake's address
 * secret never leaves it.
 */
export async function liveBirthSource(o: {
	wallet: Wallet
	node: AztecNode
	intake: AztecAddress
	artifact: ContractArtifact
	syncedBlock(): Promise<number>
	blockHash(number: number): Promise<string>
}): Promise<BirthSource> {
	const names = ["BirthAnnouncement", "ShieldDebited", "RequestPaid"]
	const [announced, debited, paid] = (await Promise.all(names.map((n) => eventMeta(o.artifact, n)))) as [
		EventMetadataDefinition,
		EventMetadataDefinition,
		EventMetadataDefinition,
	]
	const [paidTag, debitTag] = await Promise.all(
		[paid, debited].map((m) => computeLogTag(m.eventSelector.toField(), DomainSeparator.EVENT_LOG_TAG)),
	)
	const { ancestor, anchored } = anchorer(o.node)
	/** `token`'s `meta` events in `effect`, decoded from the effect itself; each field of the event is one log field. */
	const own = <T>(token: AztecAddress, effect: TxEffect, meta: EventMetadataDefinition, tag: Fr): T[] =>
		effect.publicLogs
			.filter((l) => l.contractAddress.equals(token) && l.fields[0]?.equals(tag) && l.fields.length === 1 + meta.fieldNames.length)
			.map((l) => decodeFromAbi(meta.abiType, l.fields.slice(1)) as T)
	// Exclusive.
	const through = (toBlock: number) => BlockNumber(toBlock + 1)
	const at = (m: { l2BlockNumber: number; l2BlockHash: { toString(): string } }) => ({
		block: Number(m.l2BlockNumber),
		hash: m.l2BlockHash.toString(),
	})
	return {
		syncedBlock: o.syncedBlock,
		blockHash: o.blockHash,
		async announcements(token, toBlock) {
			const filter = { contractAddress: token, scopes: [o.intake], toBlock: through(toBlock) }
			const found = await o.wallet.getPrivateEvents<BirthAnnouncement>(announced, filter)
			return found.map((f) => ({ event: f.event, txHash: f.metadata.txHash.toString(), at: at(f.metadata) }))
		},
		async requestLabel(token, ephX) {
			const view = Contract.at(token, o.artifact, o.wallet).methods.request_label_of(o.intake, ephX)
			const out = (await view.simulate({ from: o.intake } as never)) as unknown
			const label = out && typeof out === "object" && "result" in out ? (out as { result: unknown }).result : out
			if (typeof label !== "bigint") throw fixed(new Error(`request_label_of returned ${typeof label}`))
			// `open_request` never opens under a zero label: a zero here is a faulty PXE, and admitting it would strand the note.
			if (label <= 0n || label >= BN254_P) throw fixed(new Error("request_label_of returned no label"))
			return label
		},
		async payments(token, fromBlock, pin): Promise<RequestPaid[]> {
			// Anchored at the pin's hash: the node answers as of that block, or throws once it no longer holds it.
			const referenceBlock = { number: BlockNumber(pin.number), hash: BlockHash.fromString(pin.hash) }
			const query = {
				contractAddress: token,
				fromBlock: BlockNumber(fromBlock),
				toBlock: through(pin.number),
				referenceBlock,
			}
			// No `limitPerTag`: a node refuses one above its own cap, and only an empty page ends the scan.
			const page = async (afterLog: LogCursor | undefined) => {
				const answer: unknown = await o.node.getPublicLogsByTags({ ...query, tags: [{ tag: new Tag(paidTag), afterLog }] })
				// One page per tag asked; the node's schema also admits none, which must not read as the end.
				if (!Array.isArray(answer) || answer.length !== 1 || !Array.isArray(answer[0])) {
					throw fixed(new Error("node: no page of payments in the answer"))
				}
				return answer[0] as LogResult[]
			}
			const logs = await allPages(page, fromBlock, pin.number)
			return logs.map((l) => ({
				...paidLog(decodeFromAbi(paid.abiType, l.logData.slice(1)) as RawPaid),
				txHash: l.txHash.toString(),
				block: Number(l.blockNumber),
			}))
		},
		async receipt(token, txHash, pin): Promise<Receipt> {
			const asked = TxHash.fromString(txHash)
			const r = await o.node.getTxReceipt(asked, { includeTxEffect: true })
			const effect = r.txEffect
			const executed = r.executionResult === TxExecutionResult.SUCCESS
			return {
				success: executed && effect?.revertCode.isOK() === true,
				consistent: !effect || executed === effect.revertCode.isOK(),
				block: r.blockNumber ?? Number.POSITIVE_INFINITY,
				...(r.blockHash ? { blockHash: r.blockHash.toString() } : {}),
				nullifiers: (effect?.nullifiers ?? []).map((n) => n.toBigInt()),
				paid: effect ? own<RawPaid>(token, effect, paid, paidTag).map(paidLog) : [],
				debits: effect
					? own<RawDebit>(token, effect, debited, debitTag).map((d) => ({
							birthId: d.birth_id,
							owner: d.owner,
							amount: d.amount,
						}))
					: ([] as ShieldDebited[]),
				anchored: await anchored(pin, asked, r),
			}
		},
		async isAncestor(pin, block) {
			const found = await ancestor(pin, BlockHash.fromString(block.hash))
			if (found === "headerless") throw fixed(new Error(`node: block ${block.number} is in the pin's archive without a header`))
			if (found !== "absent") return found.getBlockNumber() === block.number
			// No proof either way: a block the node still reports at that height means the node is inconsistent.
			if ((await o.blockHash(block.number)).toLowerCase() === block.hash.toLowerCase()) {
				throw fixed(new Error(`node: no archive witness for block ${block.number}, which it still reports`))
			}
			return false
		},
	}
}
