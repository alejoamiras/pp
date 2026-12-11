/**
 * The registry's birth intake. The token reads it at the proof's anchor in every shield, opening and
 * payment, and refuses all three while it is zero ("birth intake unset"). The wallet hits that refusal in
 * its own simulation, past the handoff, where a send without a dry run reads as possibly sent and holds the
 * account, so the page reads the intake before the handoff. The wallet picks its anchor itself: a pause
 * landing between this read and that anchor still fails past the handoff.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { BIRTH_INTAKE_SLOT } from "@pp/label-paths"
import { BridgeFailure, messageMatches } from "../errors"
import type { AztecAddress } from "../stack-types"

export type IntakeNode = Pick<AztecNode, "getPublicStorageAt">

const pausedNow = async (node: IntakeNode, registry: AztecAddress): Promise<boolean> =>
	(await node.getPublicStorageAt("latest", SdkAddress.fromStringUnsafe(registry), new Fr(BIRTH_INTAKE_SLOT))).isZero()

/** Throws `code` when the intake reads zero at the node's latest block. */
export async function assertIntakeOpen(
	node: IntakeNode,
	registry: AztecAddress,
	code: "INTAKE_PAUSED" | "PAYMENT_PAUSED" = "INTAKE_PAUSED",
): Promise<void> {
	if (await pausedNow(node, registry)) throw new BridgeFailure(code)
}

/**
 * Whether a payment's failed dry run should read as paused: "birth intake unset" at the anchor, or
 * "intake changed" in the public step while the intake reads zero now. The re-read sees the current
 * intake, not the one the simulation saw, so a rotation followed by a pause also reads as paused. A
 * nonzero intake, or an unreadable one, leaves the refusal as it was.
 */
export async function pausedRefusal(err: unknown, node: IntakeNode, registry: AztecAddress): Promise<boolean> {
	if (messageMatches(err, /birth intake unset/)) return true
	return messageMatches(err, /intake changed/) && (await pausedNow(node, registry).catch(() => false))
}
