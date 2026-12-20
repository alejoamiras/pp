import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { Capsule, ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { describe, expect, it } from "vitest"
import { OUTPUT_SEED_SLOT, outputRandomness, outputSeedCapsule, withOneOutputSeed } from "./output-seed"

const TOKEN = AztecAddress.fromStringUnsafe(`0x00${"42".repeat(31)}`)
const OTHER = AztecAddress.fromStringUnsafe(`0x00${"43".repeat(31)}`)

describe("outputSeedCapsule", () => {
	// labelled_token's `output_seed_capsule_slot_is_pinned` holds the same value.
	it("is the token's unscoped seed slot", () => {
		expect(OUTPUT_SEED_SLOT.toString()).toBe("0x00489e4912527d98e468224b503704fed54376bb612c5f6505f42ba6776557be")
		const c = outputSeedCapsule(TOKEN, new Fr(7n))
		expect([c.contractAddress.toString(), c.storageSlot.toString(), c.data, c.scope]).toEqual([
			TOKEN.toString(),
			OUTPUT_SEED_SLOT.toString(),
			[new Fr(7n)],
			undefined,
		])
	})

	it("draws a fresh nonzero seed per draft and refuses a zero one", () => {
		const [a, b] = [outputSeedCapsule(TOKEN), outputSeedCapsule(TOKEN)]
		expect(a.data[0]?.isZero()).toBe(false)
		expect(a.data[0]?.equals(b.data[0] as Fr)).toBe(false)
		expect(() => outputSeedCapsule(TOKEN, Fr.ZERO)).toThrow(/zero output seed/)
	})
})

describe("withOneOutputSeed", () => {
	it("leaves a merged payload one seed for the token, keeping every other capsule and the rest of the payload", () => {
		const unrelated = new Capsule(TOKEN, new Fr(9n), [new Fr(1n)])
		const merged = new ExecutionPayload(
			[],
			[],
			[outputSeedCapsule(TOKEN), unrelated, outputSeedCapsule(OTHER), outputSeedCapsule(TOKEN)],
			[],
			OTHER,
		)
		const one = withOneOutputSeed(merged, TOKEN, new Fr(5n))
		expect(one.capsules.slice(0, 2)).toEqual([unrelated, merged.capsules[2]])
		expect(one.capsules.slice(2).map((c) => [c.contractAddress.toString(), c.storageSlot.toString(), c.data])).toEqual([
			[TOKEN.toString(), OUTPUT_SEED_SLOT.toString(), [new Fr(5n)]],
		])
		expect(one.feePayer).toBe(OTHER)
		expect(withOneOutputSeed(new ExecutionPayload([], [], []), TOKEN).capsules).toHaveLength(1)
	})
})

describe("outputRandomness", () => {
	// Pinned, so a changed separator or a swapped `[seed, k]` fails here; the stack's TP1 holds it to the token's own
	// notes, whose hashes the S1 it signs must list.
	it("is poseidon2 of [seed, k] under the token's separator, and refuses a zero seed", async () => {
		expect((await outputRandomness(new Fr(0x5eedn), 2)).toString()).toBe(
			"0x2a81bfd3e2f1b927e0dadef6a3fc84224fb6e879ca3154f96846911e6b978b86",
		)
		expect(() => outputRandomness(Fr.ZERO, 0)).toThrow(/zero output seed/)
	})
})
