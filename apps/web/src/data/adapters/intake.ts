/**
 * The registry's birth intake. The token reads it at the proof's anchor in every shield, opening and
 * payment, and refuses all three while it is zero ("birth intake unset"). The wallet hits that refusal in
 * its own simulation, past the handoff, where a send without a dry run reads as possibly sent and holds the
 * account, so the page reads the intake before the handoff.
 */
import { AztecAddress as SdkAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import type { AztecNode } from "@aztec-labs/aztec.js/node"
import { BIRTH_INTAKE_SLOT } from "@pp/label-paths"
import { BridgeFailure, messageMatches } from "../errors"
import type { AztecAddress } from "../stack-types"

export type IntakeNode = Pick<AztecNode, "getPublicStorageAt">

/**
 * Throws `INTAKE_PAUSED` when the intake reads zero at the node's latest block. A pause landing after this
 * read still meets the token's refusal; `intakePaused` names it where a dry run catches it.
 */
export async function assertIntakeOpen(node: IntakeNode, registry: AztecAddress): Promise<void> {
	const intake = await node.getPublicStorageAt("latest", SdkAddress.fromStringUnsafe(registry), new Fr(BIRTH_INTAKE_SLOT))
	if (intake.isZero()) throw new BridgeFailure("INTAKE_PAUSED")
}

/** The token's refusal of a proof anchored while the intake was zero. */
export const intakePaused = (err: unknown): boolean => messageMatches(err, /birth intake unset/)
