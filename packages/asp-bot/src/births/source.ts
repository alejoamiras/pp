import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { BirthAnnouncement, Inclusion, Receipt, RequestPaid } from "./check"

/** The Aztec block a scan reads as of, by number and hash. */
export type BirthPin = { number: number; hash: string }

/** `at` is the block the intake's PXE found the event in. */
export type FoundBirth = { event: BirthAnnouncement; txHash: string; at: Required<Inclusion> }

/** `through` is the last block whose payments `payments` holds whole. */
export type PaymentWindow = { payments: RequestPaid[]; through: number }

/** The intake's view of births, through its PXE and the node. */
export interface BirthSource {
	/** Syncs the intake's PXE and returns the block it now reads at; its anchor never moves back short of a reorg. */
	syncedBlock(): Promise<number>
	/** Every shield announcement `token` sent the intake in blocks `[1, toBlock]`. */
	announcements(token: AztecAddress, toBlock: number): Promise<FoundBirth[]>
	/**
	 * The label of `token`'s request whose payment names `ephX`, as the intake derives it from the ECDH of its address
	 * secret and the key `E`; the intake's PXE computes it and the secret never leaves the PXE. Throws when it cannot.
	 */
	requestLabel(token: AztecAddress, ephX: bigint): Promise<bigint>
	/**
	 * One window of `token`'s `RequestPaid` events from block `fromBlock`, at most `pin.number`, as the node answers
	 * as of `pin`: every event of blocks `[fromBlock, through]`. A window that ends below the pin is not the end of the
	 * scan. Throws when the node no longer holds `pin`.
	 */
	payments(token: AztecAddress, fromBlock: number, pin: BirthPin): Promise<PaymentWindow>
	/** Tx `txHash` as the node shows it now, anchored against `pin`, with `token`'s logs decoded from its verified effect. */
	receipt(token: AztecAddress, txHash: string, pin: BirthPin): Promise<Receipt>
	/**
	 * Whether `block`, below `pin`, is in `pin`'s archive. False when the node holds another block at that height;
	 * throws when the node cannot prove a block it still reports.
	 */
	isAncestor(pin: BirthPin, block: BirthPin): Promise<boolean>
	/** The node's hash of block `number` now. */
	blockHash(number: number): Promise<string>
}

export const sameBlock = (a: BirthPin, b: BirthPin): boolean => a.number === b.number && a.hash.toLowerCase() === b.hash.toLowerCase()
