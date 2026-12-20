import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { ragequitContentV1 } from "@pp/bridge-spec"
import type { CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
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

export type RagequitRequestInput = {
	/** The protected outputs the simulation reports (`outputsOf`): the spent notes' change. */
	outputs: readonly CreatedNote[]
	/** One ragequit exit per `ragequit` call, in message order, each of one part. */
	exits: readonly ExitEntry[]
	/** The block header the simulation used; each spend's `creation` must be proven at it (`creationOf`). */
	anchor: BlockHeader
	simulated: SimulatedEffects
}

/** The hub's ragequit message content for each part of `exits`, in order. */
const contentsOf = (exits: readonly ExitEntry[]): bigint[] =>
	exits.flatMap((e) => e.parts.map((p) => ragequitContentV1({ payee: e.payee, amount: p.amount, label: p.label.toBigInt() })))

/**
 * The request for the S1 of a transaction whose only effects are ragequits: it spends `spends`, writes `o.outputs` as
 * their change and sends `o.exits`. Each spend is a note its owner holds, resolved by the caller with its `nhkM` and its
 * creation proven at `o.anchor` (`creationOf`).
 *
 * The builder checks what only the client sees, the simulation: the nullifiers the transaction makes besides its own
 * first one are exactly the spends', its note hashes exactly the outputs, in order, and its L2→L1 messages exactly the
 * exits' parts, in order. A note the same transaction creates and spends leaves no note hash and no nullifier, so no
 * transaction proves its creation: its output is refused and the caller splits the transaction. Everything else is the
 * policy's, which the builder runs on the request before returning it, so it returns only a request the policy signs.
 *
 * The anchor rule: `o.anchor` is the header the simulation used; each spend's creating transaction is at or before it,
 * and that transaction's S1 anchor and its signer's registration strictly before it. The token publishes the S1 only
 * if the transaction's own anchor is `o.anchor` or descends from it.
 * @throws ValidityRequestError `INPUT_INVALID` for a part the wire format refuses or out of its ranges, no spend or
 *   exit, an exit not of kind `ragequit` or not of one part, or a simulation the spends, outputs or exits do not match (naming no value);
 *   `PENDING_SPEND`;
 *   `POLICY_REFUSED` with the policy's code; `MESSAGE_NOT_IN_ANCHOR` and `NODE_INCONSISTENT` for the register
 *   witness; a failed node read throws as the node does
 */
export async function ragequitValidityRequest(
	node: WitnessNode,
	link: ValidityLink,
	spends: readonly SpentNote[],
	o: RagequitRequestInput,
): Promise<ValidityRequestV1> {
	// Copied before the first await, so what is checked is what the request carries.
	const { wire, anchor, registerKey, registerIndex, simulated } = inRangeNow(() => {
		const { core, proof, registerKey, registerIndex } = copyOf(link)
		const anchor = BlockHeader.fromBuffer(o.anchor.toBuffer())
		const unread = { ...proof, register: MembershipWitness.empty(L1_TO_L2_MSG_TREE_HEIGHT) }
		const draft = { core, proof: unread, anchor, kind: "ragequit", spends, claims: [], outputs: o.outputs, exits: o.exits }
		return { wire: jsonStringify(draft), anchor, registerKey, registerIndex, simulated: effectsOf(o.simulated) }
	})
	const draft = await parsed(wire)
	// The policy refuses these too; refused here, they cost no node read.
	const ragequits = draft.exits.every((e) => e.kind === "ragequit" && e.parts.length === 1)
	if (!draft.spends.length || !draft.exits.length || !ragequits) return fail("INPUT_INVALID")
	const token = AztecAddress.fromStringUnsafe(draft.core.token)
	await inRange(async () => {
		messagesSent(contentsOf(draft.exits), simulated, draft.core)
		await spendsMade(draft.spends, simulated, token)
		await outputsWritten(draft.outputs, simulated, token)
	})
	const register = await witnessAt(node, anchor, registerKey, registerIndex)
	return policySigns({ ...draft, proof: { ...draft.proof, register } })
}
