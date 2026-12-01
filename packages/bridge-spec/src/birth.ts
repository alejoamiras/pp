/**
 * Hashes of a label born on Aztec, by a shield or by a paid request, mirrored by Noir `pp_hash::birth`.
 * The bot recomputes them to approve a birth, so a drift leaves valid births pending. Importing this
 * module initialises Barretenberg; the package root never imports it.
 */
import { poseidon2HashWithSeparator } from "@aztec-labs/foundation/crypto/sync"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { siloNullifier } from "@aztec-labs/stdlib/hash"
import { assertField, assertRange, U128_MAX } from "./fields"

/** Frozen `u32` separators ("pbl1", "pbn1", "pbi1"). */
export const DOM_SEP__PP_BIRTH_LABEL = 0x70626c31
export const DOM_SEP__PP_BIRTH_NULLIFIER = 0x70626e31
export const DOM_SEP__PP_BIRTH_ID = 0x70626931

// Checked before any Fr is built: Fr's constructor echoes a rejected value, and the birth secret is secret.
const secretFr = (birthSecret: bigint) => new Fr(assertField(birthSecret, "birthSecret", true))

/** `label′ = poseidon2_hash_with_separator([token, owner, amount, birth_secret], DOM_SEP__PP_BIRTH_LABEL)`. */
export function birthLabel(a: { token: AztecAddress; owner: AztecAddress; amount: bigint; birthSecret: bigint }): bigint {
	const amount = new Fr(assertRange(a.amount, 0n, U128_MAX, "AmountOutOfRange", "amount"))
	return poseidon2HashWithSeparator([a.token, a.owner, amount, secretFr(a.birthSecret)], DOM_SEP__PP_BIRTH_LABEL).toBigInt()
}

/** The inner birth nullifier the token pushes; the protocol silos it by the token's address. */
export function birthNullifier(a: { owner: AztecAddress; birthSecret: bigint }): bigint {
	return poseidon2HashWithSeparator([a.owner, secretFr(a.birthSecret)], DOM_SEP__PP_BIRTH_NULLIFIER).toBigInt()
}

/** The siloed birth nullifier: the value that appears on chain and that the bot looks for. */
export async function siloedBirthNullifier(a: { token: AztecAddress; owner: AztecAddress; birthSecret: bigint }): Promise<bigint> {
	return (await siloNullifier(a.token, new Fr(birthNullifier(a)))).toBigInt()
}

/** `birth_id = poseidon2_hash_with_separator([label′, birth_secret], DOM_SEP__PP_BIRTH_ID)`, emitted by the shield's public debit. */
export function birthId(a: { label: bigint; birthSecret: bigint }): bigint {
	return poseidon2HashWithSeparator([new Fr(assertField(a.label, "label")), secretFr(a.birthSecret)], DOM_SEP__PP_BIRTH_ID).toBigInt()
}

/** Frozen `u32` separators ("prl1", "prn1", "prk1", "prv1", "prc1"). */
export const DOM_SEP__PP_REQUEST_LABEL = 0x70726c31
export const DOM_SEP__PP_REQUEST_NULLIFIER = 0x70726e31
export const DOM_SEP__PP_REQUEST_KEY = 0x70726b31
export const DOM_SEP__PP_REQUEST_VALIDITY = 0x70727631
export const DOM_SEP__PP_REQUEST_COMPLETION = 0x70726331

/** A request's label, `poseidon2_hash_with_separator([token, birth_secret], DOM_SEP__PP_REQUEST_LABEL)`. */
export function requestLabel(a: { token: AztecAddress; birthSecret: bigint }): bigint {
	return poseidon2HashWithSeparator([a.token, secretFr(a.birthSecret)], DOM_SEP__PP_REQUEST_LABEL).toBigInt()
}

/** The inner nullifier of a request's birth; the protocol silos it by the token's address. */
export function requestNullifier(a: { birthSecret: bigint }): bigint {
	return poseidon2HashWithSeparator([secretFr(a.birthSecret)], DOM_SEP__PP_REQUEST_NULLIFIER).toBigInt()
}

/** The siloed request nullifier, which the opening transaction carries. */
export async function siloedRequestNullifier(a: { token: AztecAddress; birthSecret: bigint }): Promise<bigint> {
	return (await siloNullifier(a.token, new Fr(requestNullifier(a)))).toBigInt()
}

/** The hash of a request's payment key, which the intake sees; the key itself travels only in the code. */
export function requestKeyHash(a: { key: bigint }): bigint {
	return poseidon2HashWithSeparator([new Fr(assertField(a.key, "key", true))], DOM_SEP__PP_REQUEST_KEY).toBigInt()
}

/** The inner validity nullifier an opening pushes: the commitment, the key's hash and the intake. */
export function requestValidity(a: { commitment: bigint; keyHash: bigint; intake: AztecAddress }): bigint {
	const fields = [new Fr(assertField(a.commitment, "commitment")), new Fr(assertField(a.keyHash, "keyHash", true)), a.intake]
	return poseidon2HashWithSeparator(fields, DOM_SEP__PP_REQUEST_VALIDITY).toBigInt()
}

/** The siloed validity nullifier, which the opening transaction carries. */
export async function siloedRequestValidity(a: {
	token: AztecAddress
	commitment: bigint
	keyHash: bigint
	intake: AztecAddress
}): Promise<bigint> {
	return (await siloNullifier(a.token, new Fr(requestValidity(a)))).toBigInt()
}

/** The inner completion nullifier a payment pushes, once per commitment. */
export function requestCompletion(a: { commitment: bigint }): bigint {
	return poseidon2HashWithSeparator([new Fr(assertField(a.commitment, "commitment"))], DOM_SEP__PP_REQUEST_COMPLETION).toBigInt()
}

/** The siloed completion nullifier, which the paying transaction carries. */
export async function siloedRequestCompletion(a: { token: AztecAddress; commitment: bigint }): Promise<bigint> {
	return (await siloNullifier(a.token, new Fr(requestCompletion(a)))).toBigInt()
}
