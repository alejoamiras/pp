/**
 * The Aztec hashes a labelled note and an L1→L2 claim go through, from the note's commitment to the values that
 * appear on chain, mirrored by aztec-nr v6.0.0 and the protocol's `hash.nr`. Fields are bigints, range-checked
 * before any `Fr` is built (its constructor echoes a rejected value); addresses are `AztecAddress`es, which hold
 * only fields, as in `../birth`.
 */
import { DomainSeparator, MAX_NOTE_HASHES_PER_TX } from "@aztec-labs/constants"
import { poseidon2HashWithSeparator } from "@aztec-labs/foundation/crypto/poseidon"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import {
	computeLogTag,
	computeNoteHashNonce,
	computeSiloedPrivateLogFirstField,
	computeUniqueNoteHash,
	siloNoteHash,
	siloNullifier,
} from "@aztec-labs/stdlib/hash"
import { assertField, assertRange, SpecRangeError, U128_MAX } from "../fields"
import { noteCommitment } from "../note-commitment"

/**
 * aztec-nr v6.0.0 `note/partial_note.nr`'s `DOM_SEP__NOTE_COMPLETION_LOG_TAG`:
 * `poseidon2_hash_bytes("az_dom_sep__note_completion_log_tag")` as `u32`, absent from `@aztec-labs/constants`.
 */
export const DOM_SEP__NOTE_COMPLETION_LOG_TAG: number = 3372669888

const fr = (v: bigint, name: string, secret = false) => new Fr(assertField(v, name, secret))
const big = async (p: Promise<Fr>): Promise<bigint> => (await p).toBigInt()

/**
 * A labelled note's second hash round, aztec-nr `compute_note_hash(storage_slot, [commitment, value])`, as
 * `labelled_token`'s note and its public completion both compute it.
 *
 * @throws {SpecRangeError} `FieldOutOfRange` for a slot or commitment outside [0, p); `AmountOutOfRange` for a value
 * outside [0, 2^128 − 1]
 */
export async function completedNoteHash(a: { storageSlot: bigint; commitment: bigint; value: bigint }): Promise<bigint> {
	const slot = fr(a.storageSlot, "storageSlot")
	const commitment = fr(a.commitment, "commitment")
	const fields = [slot, commitment, new Fr(assertRange(a.value, 0n, U128_MAX, "AmountOutOfRange", "value"))]
	return big(poseidon2HashWithSeparator(fields, DomainSeparator.NOTE_HASH))
}

/**
 * A labelled note's inner hash: `noteCommitment(owner, label, randomness)`, then `completedNoteHash` with the slot and
 * the value. Same rejections as those two; the randomness is refused without its value.
 */
export async function labelledNoteHash(a: {
	owner: AztecAddress
	label: bigint
	randomness: bigint
	storageSlot: bigint
	value: bigint
}): Promise<bigint> {
	const commitment = await noteCommitment({ owner: a.owner.toBigInt(), label: a.label, randomness: a.randomness })
	return completedNoteHash({ storageSlot: a.storageSlot, commitment, value: a.value })
}

/** The note hash siloed by the contract that pushed it, protocol `compute_siloed_note_hash(contract, note_hash)`. */
export async function siloedNoteHash(a: { contract: AztecAddress; noteHash: bigint }): Promise<bigint> {
	return big(siloNoteHash(a.contract, fr(a.noteHash, "noteHash")))
}

/**
 * The nonce of the note hash at `noteIndex` among its transaction's note hashes, protocol
 * `compute_note_hash_nonce(first_nullifier_in_tx, note_index_in_tx)`.
 *
 * @throws {SpecRangeError} `FieldOutOfRange` for a first nullifier outside [0, p); `IndexOutOfRange` unless `noteIndex`
 * is an integer below `MAX_NOTE_HASHES_PER_TX` (64)
 */
export async function noteHashNonce(a: { firstNullifier: bigint; noteIndex: number }): Promise<bigint> {
	const first = fr(a.firstNullifier, "firstNullifier")
	if (!Number.isInteger(a.noteIndex) || a.noteIndex < 0 || a.noteIndex >= MAX_NOTE_HASHES_PER_TX)
		throw new SpecRangeError("IndexOutOfRange", "noteIndex", String(a.noteIndex))
	return big(computeNoteHashNonce(first, a.noteIndex))
}

/** The leaf the note hash tree holds, protocol `compute_unique_note_hash(note_nonce, siloed_note_hash)`. */
export async function uniqueNoteHash(a: { noteNonce: bigint; siloedNoteHash: bigint }): Promise<bigint> {
	return big(computeUniqueNoteHash(fr(a.noteNonce, "noteNonce"), fr(a.siloedNoteHash, "siloedNoteHash")))
}

/**
 * A settled labelled note's inner nullifier, aztec-nr `compute_note_nullifier(unique_note_hash, [nhk_app])`, where
 * `nhkApp` is the owner's nullifier hiding key siloed to the note's contract. A note nullified in the same transaction
 * phase that created it is nullified over its inner note hash instead. `nhkApp` is refused without its value.
 */
export async function noteNullifier(a: { uniqueNoteHash: bigint; nhkApp: bigint }): Promise<bigint> {
	const fields = [fr(a.uniqueNoteHash, "uniqueNoteHash"), fr(a.nhkApp, "nhkApp", true)]
	return big(poseidon2HashWithSeparator(fields, DomainSeparator.NOTE_NULLIFIER))
}

/** A nullifier as it appears on chain, siloed by the contract that pushed it: protocol `compute_siloed_nullifier`. */
export async function siloedNullifier(a: { contract: AztecAddress; nullifier: bigint }): Promise<bigint> {
	return big(siloNullifier(a.contract, fr(a.nullifier, "nullifier")))
}

/**
 * The inner nullifier consuming an L1→L2 message pushes, aztec-nr `compute_l1_to_l2_message_nullifier(message_hash,
 * [secret])` for the one-field secret the hub passes; `siloedNullifier` by the consuming contract gives the value on
 * chain. `secret` is refused without its value.
 */
export async function messageNullifier(a: { messageHash: bigint; secret: bigint }): Promise<bigint> {
	const fields = [fr(a.messageHash, "messageHash"), fr(a.secret, "secret", true)]
	return big(poseidon2HashWithSeparator(fields, DomainSeparator.MESSAGE_NULLIFIER))
}

/** The tag of a partial note's completion log, protocol `compute_log_tag(commitment, DOM_SEP__NOTE_COMPLETION_LOG_TAG)`. */
export async function noteCompletionLogTag(a: { commitment: bigint }): Promise<bigint> {
	return big(computeLogTag(fr(a.commitment, "commitment"), DOM_SEP__NOTE_COMPLETION_LOG_TAG))
}

/**
 * A private log's first field as it appears on chain: the tag the contract emitted, siloed by that contract, protocol
 * `compute_siloed_private_log_first_field(contract, tag)`.
 */
export async function siloedPrivateLogTag(a: { contract: AztecAddress; tag: bigint }): Promise<bigint> {
	return big(computeSiloedPrivateLogFirstField(a.contract, fr(a.tag, "tag")))
}
