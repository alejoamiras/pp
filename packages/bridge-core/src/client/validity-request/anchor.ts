import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import { fail } from "./errors"

/**
 * Blocks between the node's tip and the S1 anchor of a page that never simulates. `emit_validity` proves the anchor's
 * header in the transaction's own archive, so the anchor must be at or before the block the wallet proves at, and a
 * wallet a block or two behind the node it reads is the common case. Deeper costs nothing a claim needs: the anchor
 * steps forward to the block holding the claims' messages (`s1Anchor`), which the wallet needs to claim at all.
 */
export const S1_ANCHOR_MARGIN = 2

/**
 * The deeper margin of the one retry after the wallet could not prove the first anchor. Each attempt is a signed
 * digest against the enclave's per-nullifier cap of four, so a retry spends one and leaves two.
 */
export const S1_RETRY_MARGIN = 8

/** The anchor's number: `margin` blocks behind `tip`, never below block 1 (block 0 has no archive to prove it in). */
export function s1AnchorNumber(tip: number, margin: number): number {
	return Math.max(1, tip - margin)
}

export type AnchorNode = Pick<AztecNode, "getBlockNumber" | "getBlockData">

/**
 * The header to anchor an S1 at: `margin` blocks behind the node's tip, or the first later block whose L1→L2 tree holds
 * every leaf of `leaves` (the messages the request proves), whichever comes later. A wallet must be at or past that
 * block to consume those messages at all, so the step forward costs no wallet a provable anchor.
 * @throws ValidityRequestError `MESSAGE_NOT_IN_ANCHOR` when not even the tip holds them; an Error when the node holds no
 *   header at a number it counts to
 */
export async function s1Anchor(node: AnchorNode, margin = S1_ANCHOR_MARGIN, leaves: readonly bigint[] = []): Promise<BlockHeader> {
	const tip = await node.getBlockNumber()
	const size = leaves.reduce((s, leaf) => (leaf >= s ? leaf + 1n : s), 0n)
	for (let n = s1AnchorNumber(tip, margin); n <= tip; n++) {
		const number = BlockNumber(n)
		const header = (await node.getBlockData({ number }))?.header
		if (header?.getBlockNumber() !== number) throw new Error(`the node holds no header at block ${number}`)
		if (BigInt(header.state.l1ToL2MessageTree.nextAvailableLeafIndex) >= size) return header
	}
	return fail("MESSAGE_NOT_IN_ANCHOR")
}

/** The two asserts `emit_validity` fails with when the transaction's archive cannot prove the S1 anchor. */
const ANCHOR_UNPROVABLE = [
	"Last archive block number is smaller than the block number we want to prove against",
	"S1 anchor not in this transaction's archive",
]

function anchorUnprovable(e: unknown): boolean {
	for (let at = e, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth++)
		if (ANCHOR_UNPROVABLE.some((m) => at instanceof Error && at.message.includes(m))) return true
	return false
}

/**
 * The wallet could not prove the S1's anchor twice, at two depths: it is behind the network, or the chain moved under
 * it. The transaction failed in the wallet, so nothing reached the network.
 */
export class S1AnchorStale extends Error {
	constructor(cause: unknown) {
		super(
			"Your wallet is behind the network, so it could not prove this transaction. Nothing was sent and no funds moved. " +
				"Let your wallet finish syncing, then try again.",
			{ cause },
		)
		this.name = "S1AnchorStale"
	}
}

/**
 * `attempt` at `S1_ANCHOR_MARGIN`, and once more at `S1_RETRY_MARGIN` if the wallet could not prove that anchor.
 * `attempt` builds, signs and sends the whole transaction at its margin: a failed attempt landed nothing, so the retry
 * resends every output.
 * @throws `S1AnchorStale` when both attempts fail on the anchor; any other failure as it is, unretried
 */
export async function withS1AnchorRetry<T>(attempt: (margin: number) => Promise<T>): Promise<T> {
	try {
		return await attempt(S1_ANCHOR_MARGIN)
	} catch (e) {
		if (!anchorUnprovable(e)) throw e
	}
	try {
		return await attempt(S1_RETRY_MARGIN)
	} catch (e) {
		throw anchorUnprovable(e) ? new S1AnchorStale(e) : e
	}
}
