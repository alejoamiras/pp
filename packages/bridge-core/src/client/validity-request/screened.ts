import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import type { LabelPath } from "@pp/bridge-spec"
import type { AspLiveness, AspMembership, CreatedNote, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import {
	effectsOf,
	inRange,
	inRangeNow,
	messagesSent,
	outputsWritten,
	parsed,
	policySigns,
	type SimulatedEffects,
	spendsMade,
} from "./effects"
import { fail } from "./errors"
import { copyOf, type ValidityLink } from "./link"
import { type WitnessNode, witnessAt } from "./witness"

export type ScreenedRequestInput = {
	/** The protected outputs the simulation reports (`outputsOf`): the recipients' notes and the spender's change. */
	outputs: readonly CreatedNote[]
	/** The block header the simulation used; each spend's `creation` must be proven at it (`creationOf`). */
	anchor: BlockHeader
	simulated: SimulatedEffects
	/**
	 * The ASP's signed record, as the caller received it, and the path of each label it lists in that record's tree
	 * (label-paths' `pathFor`), keyed by label. Only the spends' labels are read.
	 */
	asp: { liveness: AspLiveness; paths: ReadonlyMap<bigint, LabelPath> }
}

const memberOf = (label: bigint, p: LabelPath): AspMembership => ({
	label: new Fr(label),
	path: { index: p.index, depth: p.depth, siblings: p.siblings.map((s) => new Fr(s)) },
})

/**
 * The request for the S1 of a screened transaction that sends no L2→L1 message: it spends `spends` and writes
 * `o.outputs`. Each spend is a note its owner holds, resolved by the caller with its `nhkM` and its creation proven at
 * `o.anchor` (`creationOf`).
 *
 * The ASP part carries `o.asp.liveness` and one member per distinct label of the spends, in the order the spends first
 * carry it, with that label's path from `o.asp.paths`: the policy proves the first against the record's root or its
 * prior and the rest against the first's, as the token's `check_labels` does, so every path must come from one tree.
 *
 * The builder checks what only the client sees, the simulation: the nullifiers the transaction makes besides its own
 * first one are exactly the spends', its note hashes exactly the outputs, in order, and it sends no L2→L1 message.
 * Everything else is the policy's, which the builder runs on the request before returning it, so it returns only a
 * request the policy signs.
 * @throws ValidityRequestError `INPUT_INVALID` for a part the wire format refuses or out of its ranges, no spend, or a
 *   simulation the spends or outputs do not match, or that sends a message (naming no value);
 *   `ASP_PATH_MISSING`; `PENDING_SPEND`;
 *   `POLICY_REFUSED` with the policy's code; `MESSAGE_NOT_IN_ANCHOR` and `NODE_INCONSISTENT` for the register
 *   witness; a failed node read throws as the node does
 */
export async function screenedValidityRequest(
	node: WitnessNode,
	link: ValidityLink,
	spends: readonly SpentNote[],
	o: ScreenedRequestInput,
): Promise<ValidityRequestV1> {
	// Copied before the first await, so what is checked is what the request carries.
	const { wire, unlisted, anchor, registerKey, registerIndex, simulated } = inRangeNow(() => {
		const { core, proof, registerKey, registerIndex } = copyOf(link)
		const anchor = BlockHeader.fromBuffer(o.anchor.toBuffer())
		const unread = { ...proof, register: MembershipWitness.empty(L1_TO_L2_MSG_TREE_HEIGHT) }
		const labels = [...new Set(spends.map((s) => s.label.toBigInt()))]
		const members = labels.flatMap((label) => {
			const path = o.asp.paths.get(label)
			return path ? [memberOf(label, path)] : []
		})
		const asp = { liveness: o.asp.liveness, members }
		const draft = { core, proof: unread, anchor, kind: "screened", spends, claims: [], outputs: o.outputs, exits: [], asp }
		const unlisted = members.length < labels.length
		return { wire: jsonStringify(draft), unlisted, anchor, registerKey, registerIndex, simulated: effectsOf(o.simulated) }
	})
	const draft = await parsed(wire)
	// The policy refuses this too; refused here, it costs no node read.
	if (!draft.spends.length) return fail("INPUT_INVALID")
	if (unlisted) return fail("ASP_PATH_MISSING")
	const token = AztecAddress.fromStringUnsafe(draft.core.token)
	await inRange(async () => {
		messagesSent([], simulated, draft.core)
		await spendsMade(draft.spends, simulated, token)
		await outputsWritten(draft.outputs, simulated, token)
	})
	const register = await witnessAt(node, anchor, registerKey, registerIndex)
	return policySigns({ ...draft, proof: { ...draft.proof, register } })
}
