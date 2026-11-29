import { describe, expect, it } from "vitest"
import { pinMismatches } from "./pins"

describe("pinMismatches", () => {
	it("lists every key whose value differs or is missing on either side, and nothing when both agree", () => {
		expect(pinMismatches({ a: "1", b: "2" }, { a: "1", b: "2" })).toEqual([])
		expect(pinMismatches({ a: "1", c: "3" }, { a: "9", b: "2" })).toEqual([
			"a: 1, committed 9",
			"c: 3, committed absent",
			"b: absent, committed 2",
		])
	})
})
