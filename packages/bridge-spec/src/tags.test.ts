import { describe, expect, it } from "vitest"
import { TAG_STRINGS, TAGS, tagWord } from "./tags"

describe("tagWord", () => {
	it("reads 1 to 31 printable ASCII bytes big-endian, and refuses anything else whole", () => {
		expect(tagWord(TAG_STRINGS.IN_V1)).toBe(BigInt(TAGS.IN_V1))
		expect(tagWord("~".repeat(31))).toBe(BigInt(`0x${"7e".repeat(31)}`))
		for (const bad of ["", "a".repeat(32), "tag\n", "é", "\u{1F600}"])
			expect(() => tagWord(bad), JSON.stringify(bad)).toThrow(/1 to 31 printable ASCII/)
	})
})
