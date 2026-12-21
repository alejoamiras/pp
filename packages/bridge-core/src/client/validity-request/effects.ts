/**
 * What every spending request's builder checks before the policy sees it: the caller's parts copied and parsed as the
 * enclave parses them, and the simulation the client alone sees held to those parts.
 */
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from "@aztec-labs/constants"
import type { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { EthAddress } from "@aztec-labs/foundation/eth-address"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { Tx } from "@aztec-labs/stdlib/tx"
import { noteHashNonce, uniqueNoteHash } from "@pp/bridge-spec/aztec/notes"
import { spendNullifier } from "@pp/tee-policy/binder"
import { siloedLabelledNote } from "@pp/tee-policy/notes"
import type { CreatedNote, SpentNote, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { ValidityRefusedError } from "@pp/tee-policy/refusals"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { decodeTxEffectHint } from "@pp/tee-policy/tx-effect-hint"
import { checkValidity } from "@pp/tee-policy/validity"
import { fail, ValidityRequestError } from "./errors"

/** One L2→L1 message a simulation reports, with the contract that sent it. */
export type SimulatedMessage = { contractAddress: AztecAddress; message: { recipient: EthAddress; content: Fr } }

/**
 * What a transaction's simulation reports of its own effects: its nullifiers (the first is the transaction's own, drawn
 * again at send), its note hashes and its L2→L1 messages, each in the transaction's order.
 */
export type SimulatedEffects = { nullifiers: readonly Fr[]; noteHashes: readonly Fr[]; l2ToL1Msgs: readonly SimulatedMessage[] }

/** What a simulation's or a proof's kernel output (`Tx["data"]`) reports of its transaction's effects, as the builder reads them. */
export const simulatedEffectsOf = (
	p: Pick<Tx["data"], "getNonEmptyNullifiers" | "getNonEmptyNoteHashes" | "getNonEmptyL2ToL1Msgs">,
): SimulatedEffects => ({
	nullifiers: p.getNonEmptyNullifiers(),
	noteHashes: p.getNonEmptyNoteHashes(),
	l2ToL1Msgs: p.getNonEmptyL2ToL1Msgs(),
})

/** A simulation's effects as plain values, copied in one synchronous step so no later change of the caller's reaches them. */
export type Effects = {
	nullifiers: bigint[]
	noteHashes: bigint[]
	messages: { sender: string; recipient: string; content: bigint }[]
}

/** `v` when it is a primitive of `type`: a caller's object standing in for one could act when it is read later. */
function primitive<T extends "bigint" | "string">(v: unknown, type: T): T extends "bigint" ? bigint : string {
	if (typeof v !== type) throw new TypeError("not a primitive")
	return v as T extends "bigint" ? bigint : string
}

/**
 * `f` of each of `xs`'s entries, read once by index up to a length read once, which must be a count of at most `max`,
 * as the policy's transaction-effect schema allows. `xs` must be an array; its iterator and methods are never called,
 * so what is copied is every entry it holds.
 */
function entriesOf<T, U>(xs: readonly T[], max: number, f: (x: T) => U): U[] {
	if (!Array.isArray(xs)) throw new TypeError("not an array")
	const n: unknown = xs.length
	if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > max)
		throw new RangeError("not a count of effects a transaction holds")
	const out: U[] = []
	for (let i = 0; i < n; i++) out.push(f(xs[i] as T))
	return out
}

/** `s` in fresh arrays of primitives, each no longer than a transaction holds; no array of the caller's is kept. */
export const effectsOf = (s: SimulatedEffects): Effects => ({
	nullifiers: entriesOf(s.nullifiers, MAX_NULLIFIERS_PER_TX, (n) => primitive(n.toBigInt(), "bigint")),
	noteHashes: entriesOf(s.noteHashes, MAX_NOTE_HASHES_PER_TX, (h) => primitive(h.toBigInt(), "bigint")),
	messages: entriesOf(s.l2ToL1Msgs, MAX_L2_TO_L1_MSGS_PER_TX, ({ contractAddress, message }) => ({
		sender: primitive(contractAddress.toString(), "string").toLowerCase(),
		recipient: primitive(message.recipient.toString(), "string").toLowerCase(),
		content: primitive(message.content.toBigInt(), "bigint"),
	})),
})

/**
 * `f`'s result; any throw, a `ValidityRequestError` included, is a fresh `INPUT_INVALID`: `f` reads the caller's
 * objects, and what they throw may hold an input.
 */
export function inRangeNow<T>(f: () => T): T {
	try {
		return f()
	} catch {
		return fail("INPUT_INVALID")
	}
}

/** `f`'s result; a throw that is not already a refusal of this module is `INPUT_INVALID`: its message may hold an input. */
export async function inRange<T>(f: () => Promise<T>): Promise<T> {
	try {
		return await f()
	} catch (e) {
		if (e instanceof ValidityRequestError) throw e
		return fail("INPUT_INVALID")
	}
}

/** The caller's parts as the enclave parses them: a copy, refused as `INPUT_INVALID` when the wire format would refuse it. */
export async function parsed(wire: string): Promise<ValidityRequestV1> {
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

/** The nullifiers the transaction makes besides its own first one, less each spend's, which must be among them once. */
async function othersThanSpends(spends: readonly SpentNote[], simulated: Effects, token: AztecAddress): Promise<Set<bigint>> {
	const made = new Set(simulated.nullifiers.slice(1))
	if (made.size !== simulated.nullifiers.length - 1) fail("INPUT_INVALID")
	for (const s of spends) if (!made.delete(await nullifierOf(s, token))) fail("INPUT_INVALID")
	return made
}

/** The nullifiers the transaction makes besides its own first one are exactly the spends', each once. */
export async function spendsMade(spends: readonly SpentNote[], simulated: Effects, token: AztecAddress): Promise<void> {
	if ((await othersThanSpends(spends, simulated, token)).size > 0) fail("INPUT_INVALID")
}

/**
 * Each spend's nullifier is one the transaction makes besides its own first one, once; other nullifiers are admitted.
 * This is the rule the policy holds the transaction to when a later spend proves an output of it (`requiredInTx` in
 * tee-policy's `provenance.ts`): the S1's required nullifiers, the spends', are among the transaction's. A transfer
 * makes others no part of a request derives: a sequence nullifier per delivery, a first contact's handshake, an
 * undeployed account's constructor.
 */
export async function spendsAmong(spends: readonly SpentNote[], simulated: Effects, token: AztecAddress): Promise<void> {
	await othersThanSpends(spends, simulated, token)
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
export async function outputsWritten(outputs: readonly CreatedNote[], simulated: Effects, token: AztecAddress): Promise<void> {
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

/**
 * Each output is held at exactly one index of the transaction's note hashes, in any order; other note hashes are
 * admitted. This is the rule the policy holds a later spend of an output to (`listedNote` in tee-policy's
 * `provenance.ts`): its note held once among the creating transaction's. A first contact's handshake note is one of
 * the others. An output held nowhere was created and spent by the transaction (`PENDING_SPEND`).
 */
export async function outputsHeldOnce(outputs: readonly CreatedNote[], simulated: Effects, token: AztecAddress): Promise<void> {
	const first = simulated.nullifiers[0] ?? fail("INPUT_INVALID")
	for (const out of outputs) {
		let held = 0
		for (const [j, h] of simulated.noteHashes.entries()) if (await heldAt(out, j, h, first, token)) held++
		if (held === 0) fail("PENDING_SPEND")
		if (held > 1) fail("INPUT_INVALID")
	}
}

/**
 * The transaction's L2→L1 messages are exactly the hub's to the portal with `contents`, in order, and no others.
 * `contents` must come from the request's own parts, never from the simulation it is checked against.
 */
export function messagesSent(contents: readonly bigint[], simulated: Effects, core: ValidityRequestV1["core"]): void {
	const hub = AztecAddress.fromStringUnsafe(core.hub).toString().toLowerCase()
	const portal = core.portal.toLowerCase()
	if (simulated.messages.length !== contents.length) fail("INPUT_INVALID")
	for (const [i, content] of contents.entries()) {
		const m = simulated.messages[i]!
		if (m.sender !== hub || m.recipient !== portal || m.content !== content) fail("INPUT_INVALID")
	}
}

/** `request`, once the shared policy signs it; a refusal is `POLICY_REFUSED` with the policy's code. */
export async function policySigns(request: ValidityRequestV1): Promise<ValidityRequestV1> {
	try {
		await checkValidity(request)
		return request
	} catch (e) {
		throw e instanceof ValidityRefusedError
			? new ValidityRequestError("POLICY_REFUSED", e.code)
			: new ValidityRequestError("INPUT_INVALID")
	}
}
