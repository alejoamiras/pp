import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { deriveMasterNullifierHidingSecretKey } from "@aztec-labs/stdlib/keys"
import { describe, expect, it } from "vitest"
import { BridgeKeys } from "./bridge-keys"

describe("BridgeKeys", () => {
	it("keeps an nhkM only for an account imported for the bridge, and shows none of it", () => {
		const secretKey = new Fr(5n)
		const keys = new BridgeKeys()
		keys.keep("a", secretKey, false)
		keys.keep("b", secretKey, true)
		keys.keep("c", secretKey, "true" as unknown as boolean)
		expect(keys.nhkOf("a")).toBeUndefined()
		expect(keys.nhkOf("c")).toBeUndefined()
		expect(keys.nhkOf("b")?.equals(deriveMasterNullifierHidingSecretKey(secretKey))).toBe(true)
		expect(JSON.stringify(keys)).toBe("{}")
		expect(Object.keys(keys)).toEqual([])
	})
})
