import { describe, expect, it } from "vitest"
import { parseLine } from "./protocol"

describe("parseLine", () => {
	it("returns a JSON object, and null for any other JSON value or a stray print", () => {
		expect(parseLine('{"event":"ready"}')).toEqual({ event: "ready" })
		for (const text of ["5", "null", "[1]", '"x"', "true", "a stray print"]) expect(parseLine(text), text).toBeNull()
	})
})
