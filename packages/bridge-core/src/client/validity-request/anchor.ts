import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import { fail } from "./errors"

/**
 * Blocks between the node's tip and the S1 anchor of a page that never simulates. `emit_validity` proves the anchor's
 * header in the transaction's own archive, so the anchor must be at or before the block the wallet proves at, and a
 * wallet a block or two behind the node it reads is the common case. The anchor steps forward to the block holding the
 * claims' messages when that is later (`s1Anchor`): a wallet needs that block to claim at all. The S1 publishes its
 * anchor's hash in clear, so the anchor tells when the claim was made, or when its messages landed if that was within
 * the margin.
 */
export const S1_ANCHOR_MARGIN = 2

/** The anchor's number: `margin` blocks behind `tip`, never below block 1 (block 0 has no archive to prove it in). */
export function s1AnchorNumber(tip: number, margin: number): number {
	return Math.max(1, tip - margin)
}

export type AnchorNode = Pick<AztecNode, "getBlockNumber" | "getBlockData">

/** Whether `header`'s L1→L2 tree holds leaf `index`: the rollup appends messages in order, so it holds every leaf below its next one. */
export const holdsLeaf = (header: Pick<BlockHeader, "state">, index: bigint): boolean =>
	BigInt(header.state.l1ToL2MessageTree.nextAvailableLeafIndex) > index

/**
 * The header to anchor an S1 at: `margin` blocks behind the node's tip, or the first later block whose L1→L2 tree holds
 * every leaf of `leaves` (the messages the request proves), whichever comes later. A wallet must be at or past that
 * block to consume those messages at all, so the step forward costs no wallet a provable anchor.
 * @throws ValidityRequestError `MESSAGE_NOT_IN_ANCHOR` when not even the tip holds them; an Error when the node holds no
 *   header at a number it counts to
 */
export async function s1Anchor(node: AnchorNode, margin = S1_ANCHOR_MARGIN, leaves: readonly bigint[] = []): Promise<BlockHeader> {
	const tip = await node.getBlockNumber()
	for (let n = s1AnchorNumber(tip, margin); n <= tip; n++) {
		const number = BlockNumber(n)
		const header = (await node.getBlockData({ number }))?.header
		if (header?.getBlockNumber() !== number) throw new Error(`the node holds no header at block ${number}`)
		if (leaves.every((leaf) => holdsLeaf(header, leaf))) return header
	}
	return fail("MESSAGE_NOT_IN_ANCHOR")
}

/**
 * How a send fails when the wallet is behind the S1's anchor: the token's two asserts in `emit_validity` (the anchor
 * is past the wallet's archive, or not in it), and the wallet's own PXE not finding a claim's message at its anchor.
 * "No non-nullified L1 to L2 message found" is not among them: that message was consumed, by another claim.
 */
const WALLET_BEHIND = [
	"Last archive block number is smaller than the block number we want to prove against",
	"S1 anchor not in this transaction's archive",
	"No L1 to L2 message found for message hash",
]

function walletBehind(e: unknown): boolean {
	for (let at = e, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth++)
		if (WALLET_BEHIND.some((m) => at instanceof Error && at.message.includes(m))) return true
	return false
}

/**
 * The wallet could not prove the S1's anchor, or does not hold the claims' messages yet: it is behind the network, or
 * the chain moved under it. The transaction failed in the wallet, so nothing reached the network.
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
 * `send`'s result, sent once. It is never retried: another attempt would ask the enclave for another signature, and
 * each nullifier has few. A repeat of the same request at the same anchor and seed asks for the same body, which the
 * enclave answers from memory without counting it.
 * @throws `S1AnchorStale` when the wallet is behind the S1's anchor; any other failure as it is
 */
export async function withS1Anchor<T>(send: () => Promise<T>): Promise<T> {
	try {
		return await send()
	} catch (e) {
		throw walletBehind(e) ? new S1AnchorStale(e) : e
	}
}
