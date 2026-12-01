import { describe, expect, test } from "vitest"
import { BN254_P } from "./parse"
import { formatRequestCode, parseRequestCode } from "./request-code"
import type { AztecAddress } from "./stack-types"

const TOKEN = `0x${"0b2c".padEnd(64, "0")}` as AztecAddress
const OTHER = `0x${"0b2d".padEnd(64, "0")}` as AztecAddress
const hex = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`
const code = { commitment: 0x1234n, key: BN254_P - 1n }

describe("a request code", () => {
	test("reads back what it was written from, upper-case hex and surrounding whitespace included", () => {
		const text = formatRequestCode(TOKEN, code)
		expect(text).toBe(`ppreq1:${TOKEN}:${hex(code.commitment)}:${hex(code.key)}`)
		expect(parseRequestCode(text, TOKEN)).toEqual({ ok: true, code })
		const upper = text.replace(/0x([0-9a-f]{64})/g, (_, h: string) => `0x${h.toUpperCase()}`)
		expect(parseRequestCode(`\n  ${upper} \t`, TOKEN)).toEqual({ ok: true, code })
	})

	test("refuses another prefix, a malformed part, a part outside the field and another token", () => {
		const parts = (p: string, t: string, c: string, k: string) => [p, t, c, k].join(":")
		const ok = [TOKEN, hex(code.commitment), hex(code.key)] as const
		const cases: [string, string][] = [
			[parts("ppreq2", ...ok), "prefix"],
			[`PPREQ1:${ok.join(":")}`, "prefix"],
			["", "prefix"],
			[`<b>ppreq1</b>:${ok.join(":")}`, "prefix"],
			[`ppreq1:${ok.slice(0, 2).join(":")}`, "format"],
			[`ppreq1:${ok.join(":")}:0x01`, "format"],
			[parts("ppreq1", TOKEN, "0x1234", hex(code.key)), "format"],
			[parts("ppreq1", TOKEN, hex(code.commitment), `${hex(code.key).slice(0, -1)}g`), "format"],
			[parts("ppreq1", TOKEN, ` ${hex(code.commitment)}`, hex(code.key)), "format"],
			[parts("ppreq1", TOKEN, hex(BN254_P), hex(code.key)), "field"],
			[parts("ppreq1", TOKEN, hex(code.commitment), hex(BN254_P + 1n)), "field"],
			[parts("ppreq1", `0x${"f".repeat(64)}`, hex(code.commitment), hex(code.key)), "field"],
			[parts("ppreq1", OTHER, hex(code.commitment), hex(code.key)), "token"],
		]
		for (const [text, reason] of cases) expect(parseRequestCode(text, TOKEN), text).toEqual({ ok: false, reason })
	})
})
