import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import {
	type BirthAnnouncement,
	type BirthTx,
	checkBirth,
	type Receipt,
	type RequestAnnouncement,
	type RequestPaid,
	type ShieldDebited,
} from "./check"
import { type Refuse, scanRequests } from "./requests"

export type FoundBirth = { event: BirthAnnouncement; txHash: string }

export type FoundRequest = { event: RequestAnnouncement; txHash: string }

/** The Aztec block a scan reads as of, by number and hash. */
export type BirthPin = { number: number; hash: string }

/** The intake's view of births, through its PXE and the node. */
export interface BirthSource {
	/** Syncs the intake's PXE and returns the block it now reads at; its anchor never moves back short of a reorg. */
	syncedBlock(): Promise<number>
	/** Every shield announcement `token` sent the intake in blocks `[1, toBlock]`. */
	announcements(token: AztecAddress, toBlock: number): Promise<FoundBirth[]>
	/** The `ShieldDebited` events `token` emitted in tx `txHash`. */
	debits(token: AztecAddress, txHash: string): Promise<ShieldDebited[]>
	/** Every request announcement `token` sent the intake in blocks `[1, toBlock]`, each one the intake's PXE validated against its tx. */
	requests(token: AztecAddress, toBlock: number): Promise<FoundRequest[]>
	/** The `RequestPaid` events of `token` in blocks `[1, toBlock]`, as the node's event endpoint reports them. */
	payments(token: AztecAddress, toBlock: number): Promise<RequestPaid[]>
	/** Tx `txHash` as the node shows it now, with `token`'s `RequestPaid` logs; with `pin`, also anchored against it. */
	receipt(token: AztecAddress, txHash: string, pin?: BirthPin): Promise<Receipt>
	/** The node's hash of block `number` now. */
	blockHash(number: number): Promise<string>
}

/**
 * Rebuilds the approved birth set from the intake's PXE on every read, so a restart or a
 * `set_poster` loses nothing. Logs carry a transaction hash and a reason, never an announced field.
 */
export class BirthReader {
	private readonly refused = new Set<string>()

	/** `intake` is the registry's birth intake this reader serves, whose keys the source's PXE holds. */
	constructor(
		private readonly src: BirthSource,
		private readonly tokens: readonly AztecAddress[],
		private readonly intake: AztecAddress,
		private readonly log: (event: string, fields: Record<string, unknown>) => void,
	) {}

	/**
	 * Approved leaves as of `pin`, unique: shields, and requests by their opening and payment. Throws while
	 * the PXE is behind `pin`, since a partial set would drop births from the next root, and when `pin`'s
	 * block changed during the scan, since the set would then mix two chains.
	 */
	async leaves(pin: BirthPin): Promise<bigint[]> {
		const synced = await this.src.syncedBlock()
		if (synced < pin.number) throw new Error(`intake PXE at block ${synced}, behind the pinned block ${pin.number}`)
		const leaves = new Set<bigint>()
		for (const token of this.tokens) {
			for (const leaf of await this.shields(token, pin.number)) leaves.add(leaf)
			for (const r of await scanRequests(this.src, token, this.intake, pin, this.refuse)) leaves.add(r.leaf)
		}
		const now = await this.src.blockHash(pin.number)
		if (now.toLowerCase() !== pin.hash.toLowerCase()) throw new Error(`block ${pin.number} changed during the birth scan`)
		return [...leaves]
	}

	private async shields(token: AztecAddress, pin: number): Promise<bigint[]> {
		const txs = new Map<string, Promise<BirthTx>>()
		const read = async (txHash: string): Promise<BirthTx> => {
			const [r, debits] = await Promise.all([this.src.receipt(token, txHash), this.src.debits(token, txHash)])
			return { ...r, debits }
		}
		const leaves: bigint[] = []
		for (const f of await this.src.announcements(token, pin)) {
			const tx = txs.get(f.txHash) ?? read(f.txHash)
			txs.set(f.txHash, tx)
			const v = await checkBirth(token, pin, f.event, await tx)
			if (v.ok) leaves.push(v.leaf)
			else this.refuse("birth_refused", f.txHash, v.reason)
		}
		return leaves
	}

	private readonly refuse = (event: "birth_refused" | Parameters<Refuse>[0], txHash: string, reason: string): void => {
		const key = `${event}:${txHash}:${reason}`
		if (this.refused.has(key)) return
		this.refused.add(key)
		this.log(event, { txHash, reason })
	}
}
