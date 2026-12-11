import { describe, expect, test } from "vitest"
import { BN254_P } from "./parse"
import { formatRequestCode, type OpensForReader, parseOpenedRequests, parseRequestCode, type RequestOpening } from "./request-code"
import type { AztecAddress } from "./stack-types"

const TOKEN = `0x${"0b2c".padEnd(64, "0")}` as AztecAddress
const OTHER = `0x${"0b2d".padEnd(64, "0")}` as AztecAddress
const hex = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`
const code = { commitment: 0x1234n, key: BN254_P - 1n, ephX: 0x5e1n }

describe("a request code", () => {
	test("reads back what it was written from, upper-case hex and surrounding whitespace included", () => {
		const text = formatRequestCode(TOKEN, code)
		expect(text).toBe(`ppreq2:${TOKEN}:${hex(code.commitment)}:${hex(code.key)}:${hex(code.ephX)}`)
		expect(parseRequestCode(text, TOKEN)).toEqual({ ok: true, code })
		const upper = text.replace(/0x([0-9a-f]{64})/g, (_, h: string) => `0x${h.toUpperCase()}`)
		expect(parseRequestCode(`\n  ${upper} \t`, TOKEN)).toEqual({ ok: true, code })
	})

	test("refuses an earlier generation's code, another prefix, a malformed part, a part outside the field and another token", () => {
		const parts = (...p: string[]) => p.join(":")
		const ok = [TOKEN, hex(code.commitment), hex(code.key), hex(code.ephX)] as const
		const cases: [string, string][] = [
			[parts("ppreq1", ...ok.slice(0, 3)), "generation"],
			[parts("ppreq1", ...ok), "generation"],
			[parts("ppreq3", ...ok), "prefix"],
			[`PPREQ2:${ok.join(":")}`, "prefix"],
			["", "prefix"],
			[`<b>ppreq2</b>:${ok.join(":")}`, "prefix"],
			[parts("ppreq2", ...ok.slice(0, 3)), "format"],
			[parts("ppreq2", ...ok, "0x01"), "format"],
			[parts("ppreq2", TOKEN, "0x1234", hex(code.key), hex(code.ephX)), "format"],
			[parts("ppreq2", TOKEN, hex(code.commitment), hex(code.key), `${hex(code.ephX).slice(0, -1)}g`), "format"],
			[parts("ppreq2", TOKEN, ` ${hex(code.commitment)}`, hex(code.key), hex(code.ephX)), "format"],
			[parts("ppreq2", TOKEN, hex(BN254_P), hex(code.key), hex(code.ephX)), "field"],
			[parts("ppreq2", TOKEN, hex(code.commitment), hex(code.key), hex(BN254_P + 1n)), "field"],
			[parts("ppreq2", `0x${"f".repeat(64)}`, hex(code.commitment), hex(code.key), hex(code.ephX)), "field"],
			[parts("ppreq2", OTHER, hex(code.commitment), hex(code.key), hex(code.ephX)), "token"],
		]
		for (const [text, reason] of cases) expect(parseRequestCode(text, TOKEN), text).toEqual({ ok: false, reason })
	})
})

/** A stand-in for the note commitment: distinct per owner, label and randomness, as the real one is. */
const commit = (owner: bigint, label: bigint, randomness: bigint) => (owner * 3n + label * 5n + randomness * 7n + 1n) % BN254_P
const [READER, OTHER_OWNER] = [0x1c4fn, 0x2b7dn]
const opensForReader: OpensForReader = async (o) => commit(READER, o.label, o.randomness) === o.commitment
const txHash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const

describe("opened requests", () => {
	const own = { label: 0x11n, randomness: 0x22n, key: 0x33n, ephX: 0x77n }
	const ownCommitment = commit(READER, own.label, own.randomness)
	const ownEvent = {
		event: { commitment: ownCommitment, key: own.key, label: own.label, randomness: own.randomness, eph_x: own.ephX },
		metadata: { txHash: txHash(1) },
	}
	const ownRow = { commitment: ownCommitment, key: own.key, ephX: own.ephX, txHash: txHash(1) }

	test("this account's own request lists; one that does not open for this account does not, and the check sees no key", async () => {
		const asked: RequestOpening[] = []
		const opens: OpensForReader = (o) => {
			asked.push(o)
			return opensForReader(o)
		}
		const elsewhere = { commitment: commit(OTHER_OWNER, 0x44n, 0x55n), key: 0x66n, label: 0x44n, randomness: 0x55n, eph_x: 0x88n }
		const listed = await parseOpenedRequests([{ event: elsewhere, metadata: { txHash: txHash(2) } }, ownEvent], opens)
		expect(listed).toStrictEqual([ownRow])
		expect(asked).toStrictEqual([
			{ commitment: elsewhere.commitment, label: elsewhere.label, randomness: elsewhere.randomness },
			{ commitment: ownCommitment, label: own.label, randomness: own.randomness },
		])
	})

	test("a row without randomness or eph_x, with a label outside the field, that does not open, or whose zero randomness does not open is dropped", async () => {
		const { eph_x: _, ...noEph } = ownEvent.event
		const found = [
			// Generation 6's event: it opens, but carries no ephemeral key to pay it with.
			{ event: noEph, metadata: { txHash: txHash(7) } },
			// Would open with a randomness of zero.
			{
				event: { commitment: commit(READER, own.label, 0n), key: 0x1n, label: own.label, eph_x: own.ephX },
				metadata: { txHash: txHash(3) },
			},
			// Would open with its label reduced into the field.
			{ event: { ...ownEvent.event, key: 0x2n, label: own.label + BN254_P }, metadata: { txHash: txHash(4) } },
			// This account's commitment under another randomness, listed before the row that opens it.
			{ event: { ...ownEvent.event, key: 0x3n, randomness: own.randomness + 1n }, metadata: { txHash: txHash(5) } },
			{
				event: { commitment: commit(OTHER_OWNER, own.label, 0n), key: 0x4n, label: own.label, randomness: 0n, eph_x: own.ephX },
				metadata: { txHash: txHash(6) },
			},
			ownEvent,
		]
		await expect(parseOpenedRequests(found, opensForReader)).resolves.toStrictEqual([ownRow])
	})

	test("a failed check rejects the read", async () => {
		const failing: OpensForReader = async () => Promise.reject(new Error("hash unavailable"))
		await expect(parseOpenedRequests([ownEvent], failing)).rejects.toThrow("hash unavailable")
	})
})
