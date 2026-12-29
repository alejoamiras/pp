import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Contract } from "@aztec-labs/aztec.js/contracts"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { TxExecutionResult, TxHash } from "@aztec-labs/aztec.js/tx"
import type { Wallet } from "@aztec-labs/aztec.js/wallet"
import { DomainSeparator } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { type ContractArtifact, decodeFromAbi, type EventMetadataDefinition } from "@aztec-labs/stdlib/abi"
import { BlockHash } from "@aztec-labs/stdlib/block"
import { computeLogTag } from "@aztec-labs/stdlib/hash"
import { type LogCursor, type LogResult, Tag } from "@aztec-labs/stdlib/logs"
import type { TxEffect } from "@aztec-labs/stdlib/tx"
import type { BirthAnnouncement, PaidLog, Receipt, ShieldDebited } from "./check"
import { effectAnchorer, PinHeaderMissingError } from "@pp/bridge-core/tx-effect"
import { BN254_P } from "@pp/bridge-spec"
import { eventMeta } from "./events"
import { windowPages } from "./pages"
import type { BirthSource, PaymentWindow } from "./source"
import { fixed } from "../error-text"

type RawDebit = { birth_id: bigint; owner: AztecAddress; amount: bigint }
type RawPaid = { commitment: bigint; payer: AztecAddress; amount: bigint; eph_x: bigint; intake: AztecAddress }

const paidLog = (r: RawPaid): PaidLog => ({ commitment: r.commitment, payer: r.payer, amount: r.amount, ephX: r.eph_x, intake: r.intake })

// Exclusive.
const through = (toBlock: number) => BlockNumber(toBlock + 1)
const at = (m: { l2BlockNumber: number; l2BlockHash: { toString(): string } }) => ({
	block: Number(m.l2BlockNumber),
	hash: m.l2BlockHash.toString(),
})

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
	const proofs = effectAnchorer(o.node)
	// The reader's own error names a block number only, so its words are safe to log whole.
	const marked = <T>(read: Promise<T>) =>
		read.catch((e: unknown) => {
			throw e instanceof PinHeaderMissingError ? fixed(e) : e
		})
	const anchored = (...a: Parameters<typeof proofs.anchored>) => marked(proofs.anchored(...a))
	const ancestor = (...a: Parameters<typeof proofs.ancestor>) => marked(proofs.ancestor(...a))
	/** `token`'s `meta` events in `effect`, decoded from the effect itself; each field of the event is one log field. */
	const own = <T>(token: AztecAddress, effect: TxEffect, meta: EventMetadataDefinition, tag: Fr): T[] =>
		effect.publicLogs
			.filter((l) => l.contractAddress.equals(token) && l.fields[0]?.equals(tag) && l.fields.length === 1 + meta.fieldNames.length)
			.map((l) => decodeFromAbi(meta.abiType, l.fields.slice(1)) as T)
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
		async payments(token, fromBlock, pin): Promise<PaymentWindow> {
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
			const window = await windowPages(page, fromBlock, pin.number)
			const payments = window.logs.map((l) => ({
				...paidLog(decodeFromAbi(paid.abiType, l.logData.slice(1)) as RawPaid),
				txHash: l.txHash.toString(),
				block: Number(l.blockNumber),
			}))
			return { payments, through: window.through }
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
				txIndex: r.txIndexInBlock,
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
