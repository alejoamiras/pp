import { describe, expect, it } from "vitest"
import { redact, remember } from "./redact"

describe("the scrub of loaded values", () => {
	it("scrubs a value bare or prefixed in any case, one holding 0x inside whole, and takes an empty one as nothing", () => {
		remember(["", "0x", "k0xv"])
		expect(redact("abc K0XV 0xk0xv")).toBe("abc [redacted] [redacted]")
		remember(["0xF"])
		expect(redact("f 0XF")).toBe("[redacted] [redacted]")
	})
})
