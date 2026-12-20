import { ARCHIVE_HEIGHT } from "@aztec-labs/constants"
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { spendNullifier } from "@pp/tee-policy/binder"
import { derive, publicInput } from "@pp/tee-policy/constrained"
import { verifyBlockHeaderInArchive } from "@pp/tee-policy/membership"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import type { ArchiveWitness, CreatedNote, ExitEntry, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { verifyAndDecodeTxEffectsAtAnchor } from "@pp/tee-policy/verify-and-decode-tx-effects"
import { fail } from "./errors"
import { copyOf, type ValidityLink } from "./link"
import { type WitnessNode, witnessAt } from "./witness"

/** What a transaction's simulation reports of its own effects: its nullifiers, the first one first, and its note hashes. */
export type SimulatedEffects = { nullifiers: readonly Fr[]; noteHashes: readonly Fr[] }

export type RagequitRequestInput = {
	/** The protected outputs the simulation reports (`outputsOf`): the spent notes' change. */
	outputs: readonly CreatedNote[]
	/** One ragequit exit per `ragequit` call, in message order, each of one part. */
	exits: readonly ExitEntry[]
	/** The block header the simulation used; each spend's `creation` must be proven at it (`creationOf`). */
	anchor: BlockHeader
	simulated: SimulatedEffects
}

/** The caller's parts as the enclave parses them: a copy, refused as `INPUT_INVALID` when the wire format would refuse it. */
async function parsed(wire: string): Promise<ValidityRequestV1> {
	const r = await ValidityRequestV1Schema.safeParseAsync(JSON.parse(wire))
	return r.success ? r.data : fail("INPUT_INVALID")
}

/** T0's effect, proven at the anchor, once `creation` was built at it; `NOT_IN_ANCHOR` otherwise. */
async function createdAt(spend: SpentNote, anchor: BlockHeader) {
	const at = publicInput(anchor, "the anchor the client simulated its spend at")
	const archive = derive(at, (h) => h.lastArchive.root)
	const inArchive = (w: ArchiveWitness) =>
		verifyBlockHeaderInArchive(
			w.header,
			new MembershipWitness(ARCHIVE_HEIGHT, BigInt(w.header.getBlockNumber()), w.siblingPath),
			archive,
		)
	try {
		await Promise.all([inArchive(spend.creation.s1Anchor), inArchive(spend.creation.reg.archive)])
		return await verifyAndDecodeTxEffectsAtAnchor(spend.creation.tx, at)
	} catch {
		return fail("NOT_IN_ANCHOR")
	}
}

/** The nullifier spending `spend` emits: its unique hash is the one T0's note hashes hold under their own nonces. */
async function nullifierOf(spend: SpentNote, anchor: BlockHeader, token: AztecAddress): Promise<bigint> {
	const t0 = await createdAt(spend, anchor)
	const note = { owner: spend.owner.address, label: spend.label.toBigInt(), value: spend.value, randomness: spend.randomness.toBigInt() }
	const siloed = await siloedLabelledNote(note, token)
	const first = t0.nullifiers[0]?.toBigInt() ?? fail("NOT_IN_ANCHOR")
	for (const [noteIndex, h] of t0.noteHashes.entries()) {
		const unique = await uniqueNoteHash({
			noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
			siloedNoteHash: siloed,
		})
		if (unique === h.toBigInt()) return spendNullifier(spend.binder.nhkM, token, unique)
	}
	return fail("INPUT_INVALID")
}

/**
 * Whether the simulation's note hashes hold `output`: siloed, or made unique under its index's nonce from the first
 * nullifier, as a simulation reports them before or after the kernel applies the nonces.
 */
async function written(output: CreatedNote, simulated: SimulatedEffects, token: AztecAddress): Promise<boolean> {
	const first = simulated.nullifiers[0]?.toBigInt()
	if (first === undefined) return false
	const n = { owner: output.owner, label: output.label.toBigInt(), value: output.value, randomness: output.randomness.toBigInt() }
	const siloed = await siloedLabelledNote(n, token)
	if (simulated.noteHashes.some((h) => h.toBigInt() === siloed)) return true
	for (const [noteIndex, h] of simulated.noteHashes.entries()) {
		const unique = await uniqueNoteHash({
			noteNonce: await noteHashNonce({ firstNullifier: first, noteIndex }),
			siloedNoteHash: siloed,
		})
		if (unique === h.toBigInt()) return true
	}
	return false
}

/**
 * The request for the S1 of a transaction whose only effects are ragequits: it spends `spends`, writes `o.outputs` as
 * their change and sends `o.exits`. Each spend is a note its owner holds, resolved by the caller with its `nhkM` and its
 * creation proven at `o.anchor` (`creationOf`); its nullifier must be one the simulation reports. A note created in
 * the same transaction and spent by it leaves no note hash and no nullifier, so no transaction proves its creation: an
 * output the simulation reports but whose note hash it does not hold is refused, and the caller splits the transaction.
 *
 * The anchor rule is claims': `o.anchor` is the header the simulation used, each spend's creation and its S1's anchor
 * are at or before it, and the token does not yet check that the transaction's own anchor descends from it.
 * @throws ValidityRequestError `INPUT_INVALID` for no spend or exit, a part the wire format refuses, a spend the
 *   simulation does not make (its nullifier under its binder), two spends of one note, or an exit that is not one
 *   ragequit part;
 *   `PENDING_SPEND`; `NOT_IN_ANCHOR` for a creation proven at another anchor; `MESSAGE_NOT_IN_ANCHOR` and
 *   `NODE_INCONSISTENT` for the register witness; a failed node read throws as the node does
 */
export async function ragequitValidityRequest(
	node: WitnessNode,
	link: ValidityLink,
	spends: readonly SpentNote[],
	o: RagequitRequestInput,
): Promise<ValidityRequestV1> {
	// Copied before the first read, so what is checked is what the request carries.
	const wire = jsonStringify({ spends, outputs: o.outputs, exits: o.exits })
	const anchor = BlockHeader.fromBuffer(o.anchor.toBuffer())
	const { core, proof, registerKey, registerIndex } = copyOf(link)
	const simulated = { nullifiers: [...o.simulated.nullifiers], noteHashes: [...o.simulated.noteHashes] }
	const parts = JSON.parse(wire) as Pick<ValidityRequestV1, "spends" | "outputs" | "exits">
	const register = await witnessAt(node, anchor, registerKey, registerIndex)
	const request = await parsed(jsonStringify({ core, proof: { ...proof, register }, anchor, kind: "ragequit", claims: [], ...parts }))
	const oneRagequit = (e: ExitEntry) => e.kind === "ragequit" && e.parts.length === 1
	if (request.spends.length === 0 || request.exits.length === 0 || !request.exits.every(oneRagequit)) return fail("INPUT_INVALID")
	const token = AztecAddress.fromStringUnsafe(core.token)
	const made = new Set(simulated.nullifiers.map((n) => n.toBigInt()))
	const spent = new Set<bigint>()
	for (const s of request.spends) {
		const nullifier = await nullifierOf(s, request.anchor, token)
		if (!made.has(nullifier) || spent.has(nullifier)) return fail("INPUT_INVALID")
		spent.add(nullifier)
	}
	for (const out of request.outputs) if (!(await written(out, simulated, token))) return fail("PENDING_SPEND")
	return request
}
