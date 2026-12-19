import { poseidon2HashBytes } from "@aztec-labs/foundation/crypto/poseidon"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeFeeJuiceMessageNullifier } from "@aztec-labs/stdlib/messaging"
import { describe, expect, it } from "vitest"
import { BN254_P, SpecRangeError, U128_MAX } from "../fields"
import {
	completedNoteHash,
	DOM_SEP__NOTE_COMPLETION_LOG_TAG,
	labelledNoteHash,
	messageNullifier,
	noteCompletionLogTag,
	noteHashNonce,
	noteNullifier,
	siloedNoteHash,
	siloedNullifier,
	siloedPrivateLogTag,
	uniqueNoteHash,
} from "./notes"

const P = BN254_P
const contract = AztecAddress.fromBigIntUnsafe(99n)

async function rejection(f: () => Promise<unknown>): Promise<SpecRangeError> {
	try {
		await f()
	} catch (e) {
		if (e instanceof SpecRangeError) return e
		throw e
	}
	throw new Error("no error")
}

/** Every field input of every mirror, each refused at p under its own name. */
const FIELD_INPUTS: [string, (v: bigint) => Promise<unknown>][] = [
	["storageSlot", (v) => completedNoteHash({ storageSlot: v, commitment: 1n, value: 1n })],
	["commitment", (v) => completedNoteHash({ storageSlot: 1n, commitment: v, value: 1n })],
	["noteHash", (v) => siloedNoteHash({ contract, noteHash: v })],
	["firstNullifier", (v) => noteHashNonce({ firstNullifier: v, noteIndex: 0 })],
	["noteNonce", (v) => uniqueNoteHash({ noteNonce: v, siloedNoteHash: 1n })],
	["siloedNoteHash", (v) => uniqueNoteHash({ noteNonce: 1n, siloedNoteHash: v })],
	["uniqueNoteHash", (v) => noteNullifier({ uniqueNoteHash: v, nhkApp: 1n })],
	["nhkApp", (v) => noteNullifier({ uniqueNoteHash: 1n, nhkApp: v })],
	["nullifier", (v) => siloedNullifier({ contract, nullifier: v })],
	["messageHash", (v) => messageNullifier({ messageHash: v, secret: 1n })],
	["secret", (v) => messageNullifier({ messageHash: 1n, secret: v })],
	["commitment", (v) => noteCompletionLogTag({ commitment: v })],
	["tag", (v) => siloedPrivateLogTag({ contract, tag: v })],
]

describe("labelled note and claim hashes", () => {
	it("the completion log tag separator is aztec-nr's, derived from its name", async () => {
		const derived = (await poseidon2HashBytes(Buffer.from("az_dom_sep__note_completion_log_tag"))).toBigInt() & 0xffff_ffffn
		expect(BigInt(DOM_SEP__NOTE_COMPLETION_LOG_TAG)).toBe(derived)
	})

	// labelled_token's `note_hash_is_unchanged` freezes this value for every note already written.
	it("pins the note hash for owner 50, label 7, randomness 42, slot 13, value 17", async () => {
		const note = { owner: AztecAddress.fromBigIntUnsafe(50n), label: 7n, randomness: 42n, storageSlot: 13n, value: 17n }
		expect(await labelledNoteHash(note)).toBe(0x0b7d6c6d0fe1156046658f69555c26b40549b356ed149db53ff38945a6c97f14n)
	})

	it("agrees with the SDK's fee-juice message nullifier, the same hash for a one-field secret", async () => {
		const [messageHash, secret] = [0x00c0ffeen, 0x5ec2e7n]
		const sdk = await computeFeeJuiceMessageNullifier(new Fr(messageHash), new Fr(secret))
		expect(await messageNullifier({ messageHash, secret })).toBe(sdk.toBigInt())
	})

	it("refuses each field input at p under its name, and echoes neither secret", async () => {
		for (const [name, call] of FIELD_INPUTS) {
			const err = await rejection(() => call(P))
			expect([err.code, err.field], name).toEqual(["FieldOutOfRange", name])
			if (name === "nhkApp" || name === "secret") {
				expect(err.value, name).toBeUndefined()
				expect(err.message, name).not.toContain(P.toString(16))
			}
		}
	})

	it("refuses a value above u128 and a note index outside the transaction's note hashes", async () => {
		const value = await rejection(() => completedNoteHash({ storageSlot: 1n, commitment: 1n, value: U128_MAX + 1n }))
		expect([value.code, value.field]).toEqual(["AmountOutOfRange", "value"])
		for (const noteIndex of [-1, 64, 1.5]) {
			const err = await rejection(() => noteHashNonce({ firstNullifier: 1n, noteIndex }))
			expect([err.code, err.field], String(noteIndex)).toEqual(["IndexOutOfRange", "noteIndex"])
		}
	})
})
