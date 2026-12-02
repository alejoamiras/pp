import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { BirthAnnouncement, Inclusion, Receipt, RequestAnnouncement, RequestPaid } from "./check"

/** The Aztec block a scan reads as of, by number and hash. */
export type BirthPin = { number: number; hash: string }

/** `at` is the block the intake's PXE found the event in. */
export type FoundBirth = { event: BirthAnnouncement; txHash: string; at: Required<Inclusion> }

export type FoundRequest = { event: RequestAnnouncement; txHash: string; at: Required<Inclusion> }

/** The intake's view of births, through its PXE and the node. */
export interface BirthSource {
	/** Syncs the intake's PXE and returns the block it now reads at; its anchor never moves back short of a reorg. */
	syncedBlock(): Promise<number>
	/** Every shield announcement `token` sent the intake in blocks `[1, toBlock]`. */
	announcements(token: AztecAddress, toBlock: number): Promise<FoundBirth[]>
	/** Every request announcement `token` sent the intake in blocks `[1, toBlock]`, each one the intake's PXE validated against its tx. */
	requests(token: AztecAddress, toBlock: number): Promise<FoundRequest[]>
	/**
	 * The `RequestPaid` events of `token` in blocks `[fromBlock, pin.number]`, as the node answers as of `pin`.
	 * Throws when the node no longer holds `pin`.
	 */
	payments(token: AztecAddress, fromBlock: number, pin: BirthPin): Promise<RequestPaid[]>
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
