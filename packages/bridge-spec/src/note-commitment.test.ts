import { poseidon2HashBytes } from "@aztec-labs/foundation/crypto/poseidon"
import { describe, expect, it } from "vitest"
import { BN254_P, SpecRangeError } from "./fields"
import { DOM_SEP__PARTIAL_NOTE_COMMITMENT, noteCommitment } from "./note-commitment"

const base = { owner: 50n, label: 7n, randomness: 42n }
const INPUTS = ["owner", "label", "randomness"] as const

async function rejection(p: Promise<unknown>): Promise<SpecRangeError> {
	try {
		await p
	} catch (e) {
		if (e instanceof SpecRangeError) return e
		throw e
	}
	throw new Error("no error")
}

describe("note commitment", () => {
	it("the separator is aztec-nr's, derived from its name", async () => {
		const derived = (await poseidon2HashBytes(Buffer.from("az_dom_sep__partial_note_commitment"))).toBigInt() & 0xffff_ffffn
		expect(BigInt(DOM_SEP__PARTIAL_NOTE_COMMITMENT)).toBe(derived)
	})

	// The same row of the shared vectors, which the keystone asserts against Noir `pp_hash::birth::note_commitment`.
	it("pins the commitment for owner 50, label 7, randomness 42", async () => {
		expect(await noteCommitment(base)).toBe(0x12c0ec7d940ae6200682ab086cc893fb52bd5c3c84425d7429114991c922ad93n)
	})

	it("accepts zero for each input", async () => {
		for (const k of INPUTS) {
			const c = await noteCommitment({ ...base, [k]: 0n })
			expect(c >= 0n && c < BN254_P, k).toBe(true)
		}
	})

	it("refuses a value ≥ p for each input, and echoes none for the randomness", async () => {
		const v = BN254_P + 0x5ec4e7n
		for (const k of INPUTS) {
			const err = await rejection(noteCommitment({ ...base, [k]: v }))
			expect([err.code, err.field], k).toEqual(["FieldOutOfRange", k])
		}
		const err = await rejection(noteCommitment({ ...base, randomness: v }))
		expect(err.value).toBeUndefined()
		for (const text of [err.message, JSON.stringify(err), String(err.cause)]) {
			expect(text).not.toContain(v.toString())
			expect(text).not.toContain(v.toString(16))
		}
	})
})
