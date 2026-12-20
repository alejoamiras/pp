import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { EthAddress } from "@aztec-labs/foundation/eth-address"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { ragequitContentV1 } from "@pp/bridge-spec"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { spendNullifier } from "@pp/tee-policy/binder"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import type { CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRefusedError } from "@pp/tee-policy/refusals"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { decodeTxEffectHint } from "@pp/tee-policy/tx-effect-hint"
import { checkValidity } from "@pp/tee-policy/validity"
import { fail, ValidityRequestError } from "./errors"
import { copyOf, type ValidityLink } from "./link"
import { type WitnessNode, witnessAt } from "./witness"

/** One L2→L1 message a simulation reports, with the contract that sent it. */
export type SimulatedMessage = { contractAddress: AztecAddress; message: { recipient: EthAddress; content: Fr } }

/**
 * What a transaction's simulation reports of its own effects: its nullifiers (the first is the transaction's own, drawn
 * again at send), its note hashes and its L2→L1 messages, each in the transaction's order.
 */
export type SimulatedEffects = { nullifiers: readonly Fr[]; noteHashes: readonly Fr[]; l2ToL1Msgs: readonly SimulatedMessage[] }

export type RagequitRequestInput = {
	/** The protected outputs the simulation reports (`outputsOf`): the spent notes' change. */
	outputs: readonly CreatedNote[]
	/** One ragequit exit per `ragequit` call, in message order, each of one part. */
	exits: readonly ExitEntry[]
	/** The block header the simulation used; each spend's `creation` must be proven at it (`creationOf`). */
	anchor: BlockHeader
	simulated: SimulatedEffects
}

/** A simulation's effects as plain values, copied in one synchronous step so no later change of the caller's reaches them. */
type Effects = {
	nullifiers: bigint[]
	noteHashes: bigint[]
	messages: { sender: string; recipient: string; content: bigint }[]
}

const effectsOf = (s: SimulatedEffects): Effects => ({
	nullifiers: s.nullifiers.map((n) => n.toBigInt()),
	noteHashes: s.noteHashes.map((h) => h.toBigInt()),
	messages: s.l2ToL1Msgs.map(({ contractAddress, message }) => ({
		sender: contractAddress.toString().toLowerCase(),
		recipient: message.recipient.toString().toLowerCase(),
		content: message.content.toBigInt(),
	})),
})

/**
 * `f`'s result; any throw, a `ValidityRequestError` included, is a fresh `INPUT_INVALID`: `f` reads the caller's
 * objects, and what they throw may hold an input.
 */
function inRangeNow<T>(f: () => T): T {
	try {
		return f()
	} catch {
		return fail("INPUT_INVALID")
	}
}

/** `f`'s result; a throw that is not already a refusal of this module is `INPUT_INVALID`: its message may hold an input. */
async function inRange<T>(f: () => Promise<T>): Promise<T> {
	try {
		return await f()
	} catch (e) {
		if (e instanceof ValidityRequestError) throw e
		return fail("INPUT_INVALID")
	}
}

/** The caller's parts as the enclave parses them: a copy, refused as `INPUT_INVALID` when the wire format would refuse it. */
async function parsed(wire: string): Promise<ValidityRequestV1> {
	const r = await inRange(() => ValidityRequestV1Schema.safeParseAsync(JSON.parse(wire)))
	return r.success ? r.data : fail("INPUT_INVALID")
}

/** The nullifier spending `spend` emits: its unique hash is the one its creating transaction holds under its own nonce. */
async function nullifierOf(spend: SpentNote, token: AztecAddress): Promise<bigint> {
	const t0 = decodeTxEffectHint(spend.creation.tx.txEffectsHints.txEffect)
	const note = { owner: spend.owner.address, label: spend.label.toBigInt(), value: spend.value, randomness: spend.randomness.toBigInt() }
	const siloed = await siloedLabelledNote(note, token)
	const first = t0.nullifiers[0]?.toBigInt() ?? fail("INPUT_INVALID")
	for (const [noteIndex, h] of t0.noteHashes.entries()) {
		const unique = await uniqueNoteHash({
			noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
			siloedNoteHash: siloed,
		})
		if (unique === h.toBigInt()) return spendNullifier(spend.binder.nhkM, token, unique)
	}
	return fail("INPUT_INVALID")
}

/** The nullifiers the transaction makes besides its own first one are exactly the spends', each once. */
async function spendsMade(spends: readonly SpentNote[], simulated: Effects, token: AztecAddress): Promise<void> {
	const made = new Set(simulated.nullifiers.slice(1))
	if (made.size !== simulated.nullifiers.length - 1) fail("INPUT_INVALID")
	for (const s of spends) if (!made.delete(await nullifierOf(s, token))) fail("INPUT_INVALID")
	if (made.size > 0) fail("INPUT_INVALID")
}

/** `n`'s hash at `noteIndex` of the transaction's note hashes: siloed, or made unique under that index's nonce. */
async function heldAt(n: CreatedNote, noteIndex: number, h: bigint, first: bigint, token: AztecAddress): Promise<boolean> {
	const note = { owner: n.owner, label: n.label.toBigInt(), value: n.value, randomness: n.randomness.toBigInt() }
	const siloed = await siloedLabelledNote(note, token)
	if (h === siloed) return true
	return h === (await uniqueNoteHash({ noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }), siloedNoteHash: siloed }))
}

/**
 * The transaction's note hashes are exactly the outputs, one each and in order: an output it holds no hash for was
 * created and spent by it (`PENDING_SPEND`), and a hash no output accounts for is a note the S1 would not list.
 */
async function outputsWritten(outputs: readonly CreatedNote[], simulated: Effects, token: AztecAddress): Promise<void> {
	const first = simulated.nullifiers[0] ?? fail("INPUT_INVALID")
	const free = new Set(simulated.noteHashes.keys())
	let last = -1
	for (const out of outputs) {
		let found: number | undefined
		for (const j of free) if (await heldAt(out, j, simulated.noteHashes[j]!, first, token)) found ??= j
		if (found === undefined) return fail("PENDING_SPEND")
		if (found < last) fail("INPUT_INVALID")
		free.delete(found)
		last = found
	}
	if (free.size > 0) fail("INPUT_INVALID")
}

/** The transaction's L2→L1 messages are the exits' and only those, in order: the hub's ragequit message to the portal for each part. */
function exitsSent(exits: readonly ExitEntry[], simulated: Effects, core: ValidityRequestV1["core"]): void {
	const hub = AztecAddress.fromStringUnsafe(core.hub).toString().toLowerCase()
	const portal = core.portal.toLowerCase()
	const sent = exits.flatMap((e) =>
		e.parts.map((p) => ragequitContentV1({ payee: e.payee, amount: p.amount, label: p.label.toBigInt() })),
	)
	if (simulated.messages.length !== sent.length) fail("INPUT_INVALID")
	for (const [i, content] of sent.entries()) {
		const m = simulated.messages[i]!
		if (m.sender !== hub || m.recipient !== portal || m.content !== content) fail("INPUT_INVALID")
	}
}

/** `request`, once the shared policy signs it; a refusal is `POLICY_REFUSED` with the policy's code. */
async function policySigns(request: ValidityRequestV1): Promise<ValidityRequestV1> {
	try {
		await checkValidity(request)
		return request
	} catch (e) {
		throw e instanceof ValidityRefusedError
			? new ValidityRequestError("POLICY_REFUSED", e.code)
			: new ValidityRequestError("INPUT_INVALID")
	}
}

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
		exitsSent(draft.exits, simulated, draft.core)
		await spendsMade(draft.spends, simulated, token)
		await outputsWritten(draft.outputs, simulated, token)
	})
	const register = await witnessAt(node, anchor, registerKey, registerIndex)
	return policySigns({ ...draft, proof: { ...draft.proof, register } })
}
