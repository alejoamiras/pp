import { readFileSync } from "node:fs"
import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { describe, expect, test } from "vitest"
import { VALIDITY_ANCHOR_SLOT, validityAnchorCapsule } from "../src/index"
import { clean, literal } from "./noir-source"

const NAME = "PP_LABELLED_TOKEN::VALIDITY_ANCHOR"

describe("the S1 anchor capsule", () => {
	test("its slot is the token's VALIDITY_ANCHOR_CAPSULE", () => {
		const source = clean(
			readFileSync(join(import.meta.dirname, "../../../contracts/bridge/aztec/labelled_token/src/validity.nr"), "utf8"),
		)
		expect(source).toContain(`pub global VALIDITY_ANCHOR_CAPSULE: Field = sha256_to_field(${literal(NAME)}.as_bytes());`)
		expect(VALIDITY_ANCHOR_SLOT.equals(sha256ToField([Buffer.from(NAME)]))).toBe(true)
	})

	test("it holds the anchor's block number as its one field, unscoped", () => {
		const token = AztecAddress.fromBigIntUnsafe(0x70c3n)
		const capsule = validityAnchorCapsule(token, 4_294_967_295)
		expect(capsule.contractAddress.equals(token)).toBe(true)
		expect(capsule.storageSlot.equals(VALIDITY_ANCHOR_SLOT)).toBe(true)
		expect(capsule.data.map((f) => f.toBigInt())).toEqual([4_294_967_295n])
		expect(capsule.scope).toBeUndefined()
	})

	test.each([-1, 4_294_967_296, 1.5, Number.NaN])("it refuses %s, which is not a u32", (n) => {
		expect(() => validityAnchorCapsule(AztecAddress.ZERO, n)).toThrow(RangeError)
	})
})
