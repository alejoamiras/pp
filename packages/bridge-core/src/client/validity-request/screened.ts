import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { exitContentV1, type LabelPath } from "@pp/bridge-spec"
import type { AspLiveness, AspMembership, CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import {
	effectsOf,
	inRange,
	inRangeNow,
	messagesSent,
	outputsHeldOnce,
	parsed,
	policySigns,
	type SimulatedEffects,
	spendsAmong,
} from "./effects"
import { fail } from "./errors"
import { copyOf, type ValidityLink } from "./link"
import { type WitnessNode, witnessAt } from "./witness"

export type ScreenedRequestInput = {
	/** The protected outputs the simulation reports (`outputsOf`): the recipients' notes and the spender's change. */
	outputs: readonly CreatedNote[]
	/**
	 * One screened exit per `exit_private` (one part) or `exit_private_pair` (two parts) call, in message order; none,
	 * the default, for a transaction that sends no message.
	 */
	exits?: readonly ExitEntry[]
	/** The block header the simulation used; each spend's `creation` must be proven at it (`creationOf`). */
	anchor: BlockHeader
	simulated: SimulatedEffects
	/**
	 * The ASP's signed record, as the caller received it, and the path of each label it lists in that record's tree
	 * (label-paths' `pathFor`), keyed by label. Only the spends' labels are read.
	 */
	asp: { liveness: AspLiveness; paths: ReadonlyMap<bigint, LabelPath> }
}

/** The hub's message content for each of `exits`, in order: one message per exit, for the sum of its parts. */
const contentsOf = (exits: readonly ExitEntry[]): bigint[] =>
	exits.map((e) => exitContentV1({ payee: e.payee, amount: e.parts.reduce((sum, p) => sum + p.amount, 0n) }))

const memberOf = (label: bigint, p: LabelPath): AspMembership => ({
	label: new Fr(label),
	path: { index: p.index, depth: p.depth, siblings: p.siblings.map((s) => new Fr(s)) },
})

/**
 * The request for the S1 of a screened transaction: it spends `spends`, writes `o.outputs` and sends `o.exits`. Each
 * spend is a note its owner holds, resolved by the caller with its `nhkM` and its creation proven at
 * `o.anchor` (`creationOf`).
 *
 * The ASP part carries `o.asp.liveness` and one member per distinct label of the spends, in the order the spends first
 * carry it, with that label's path from `o.asp.paths`: the policy proves the first against the record's root or its
 * prior and the rest against the first's, as the token's `check_labels` does, so every path must come from one tree.
 *
 * The builder checks what only the client sees, the simulation, by the rules the policy holds the transaction to when
 * a later spend proves one of its outputs: each spend's nullifier is among the transaction's past its first, each
 * output is held once among its note hashes (`spendsAmong`, `outputsHeldOnce`), and its L2→L1 messages are exactly the
 * exits', in order.
 * Everything else is the policy's, which the builder runs on the request before returning it, so it returns only a
 * request the policy signs.
 * @throws ValidityRequestError `INPUT_INVALID` for a part the wire format refuses or out of its ranges (an exit of no
 *   part among them), no spend, an exit not of kind `screened`, or a simulation that does not make each spend's
 *   nullifier once, holds an output at more than one index, or sends other messages than the exits' (naming no value);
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
		// One read of the caller's spends: the members are picked for the labels the request carries.
		const read: { label: string }[] = JSON.parse(jsonStringify(spends))
		const labels = [...new Set(read.map((s) => BigInt(s.label)))]
		const members = labels.flatMap((label) => {
			const path = o.asp.paths.get(label)
			return path ? [memberOf(label, path)] : []
		})
		const asp = { liveness: o.asp.liveness, members }
		const exits = o.exits ?? []
		const draft = { core, proof: unread, anchor, kind: "screened", spends: read, claims: [], outputs: o.outputs, exits, asp }
		const unlisted = members.length < labels.length
		return { wire: jsonStringify(draft), unlisted, anchor, registerKey, registerIndex, simulated: effectsOf(o.simulated) }
	})
	const draft = await parsed(wire)
	// The policy refuses these too; refused here, they cost no node read. The wire format holds a pair to two parts, and
	// an exit of none sums to an amount out of range; a part of 0 hides inside a sum the hub would send.
	const screenedExit = (e: ExitEntry) => e.kind === "screened" && e.parts.every((p) => p.amount > 0n)
	if (!draft.spends.length || !draft.exits.every(screenedExit)) return fail("INPUT_INVALID")
	if (unlisted) return fail("ASP_PATH_MISSING")
	const token = AztecAddress.fromStringUnsafe(draft.core.token)
	await inRange(async () => {
		messagesSent(contentsOf(draft.exits), simulated, draft.core)
		await spendsAmong(draft.spends, simulated, token)
		await outputsHeldOnce(draft.outputs, simulated, token)
	})
	const register = await witnessAt(node, anchor, registerKey, registerIndex)
	return policySigns({ ...draft, proof: { ...draft.proof, register } })
}
