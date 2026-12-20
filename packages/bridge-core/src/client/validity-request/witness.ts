import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import { publicInput } from "@pp/tee-policy/constrained"
import { verifyL1ToL2MessageMembership } from "@pp/tee-policy/membership"
import type { L1ToL2Witness } from "@pp/tee-policy/policy-signer"
import { fail } from "./errors"

export type WitnessNode = Pick<AztecNode, "getL1ToL2MessageMembershipWitness">

/** `key`'s leaf in `anchor`'s L1→L2 tree, at `index` and folding to the anchor's root. */
export async function witnessAt(node: WitnessNode, anchor: BlockHeader, key: Fr, index: bigint): Promise<L1ToL2Witness> {
	const found = (await node.getL1ToL2MessageMembershipWitness({ hash: await anchor.hash() }, key)) ?? fail("MESSAGE_NOT_IN_ANCHOR")
	if (found[0] !== index) fail("NODE_INCONSISTENT")
	const witness = MembershipWitness.fromSiblingPath(index, found[1])
	const root = publicInput(anchor.state.l1ToL2MessageTree.root, "the anchor the client simulated its transaction at")
	await verifyL1ToL2MessageMembership(key, witness, root).catch(() => fail("NODE_INCONSISTENT"))
	return witness
}
