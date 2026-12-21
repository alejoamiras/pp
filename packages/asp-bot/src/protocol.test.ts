import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import { decodeSigned, line, parseLine, signedEvent } from "./protocol"
import { RecordSigner, type SignedRecord, signerConfig } from "./record-signer"

// A throwaway key from a public seed, for this test only.
const KEY = "0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed0003"

describe("parseLine", () => {
	it("returns a JSON object, and null for any other JSON value or a stray print", () => {
		expect(parseLine('{"event":"ready"}')).toEqual({ event: "ready" })
		for (const text of ["5", "null", "[1]", '"x"', "true", "a stray print"]) expect(parseLine(text), text).toBeNull()
	})
})

describe("the signed event", () => {
	it("carries a signed record and its lists in the version-1 wire form, which reads back equal, and never the key", async () => {
		const out: SignedRecord[] = []
		const settings = {
			privateKey: KEY,
			chainId: 31337,
			rollupVersion: 1,
			registry: `0x${"0a".repeat(31)}01`,
			windowSec: 900,
			inclusionMarginSec: 144,
		} as const
		const signer = new RecordSigner(signerConfig(settings), (r) => out.push(r))
		const pool = [1n, 2n].map(aspLeaf)
		const at = 1_800_000_000n
		const e = { number: 7n, hash: `0x${"11".repeat(32)}` as const, timestamp: at - 24n }
		await signer.observe({ aztecTime: at, sequence: 4n, e, pool, poolRoot: buildLeanImt(pool).root, birth: [] }, 0n)
		const text = line(signedEvent(out[0]!))
		const event = parseLine(text)!
		expect(decodeSigned(event)).toEqual(out[0])
		for (const form of [KEY.slice(2), BigInt(KEY).toString()]) expect(text.toLowerCase()).not.toContain(form)
		// The parent reads only the wire form's keys: a line with any other is refused whole.
		const extra = { ...(event.record as object), privateKey: KEY }
		expect(() => decodeSigned({ record: extra })).toThrow(expect.objectContaining({ code: "ASP_RECORD_MALFORMED" }))
	})
})
