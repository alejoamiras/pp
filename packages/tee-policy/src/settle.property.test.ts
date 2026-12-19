import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import * as fc from "fast-check"
import { beforeAll, describe, expect, it } from "vitest"
import { propertyParams } from "../../../vitest.base"
import { nextCheckpoint, SYNTHETIC_CORE as CORE, type SettleWorld, settleWorld } from "../fixtures/synthetic"
import type { SettleRequestV2 } from "./policy-signer"
import { SETTLE_REFUSALS, type SettleRefusal } from "./refusals"
import { SettleRequestV2Schema } from "./requests"
import { checkSettle, SettleRefusedError } from "./settle"

/** `undefined` when the policy signs `r`, else its refusal code; anything else thrown fails the property. */
async function refusalOf(r: SettleRequestV2): Promise<SettleRefusal | undefined> {
	try {
		await checkSettle(r)
		return undefined
	} catch (err) {
		if (err instanceof SettleRefusedError) return err.code
		throw err
	}
}

/** A wire leaf by its path; in a base64 buffer (a membership witness: its index, then each sibling), one 32-byte word. */
type Leaf = { path: (string | number)[]; word?: number }

const HEX = /^0x[0-9a-f]+$/i
const DECIMAL = /^\d+$/

const nameOf = ({ path, word }: Leaf) => path.join(".") + (word === undefined ? "" : `#${word}`)

/** The wire leaves of a request. A string that is neither hex nor decimal must be base64 of whole 32-byte words. */
function leaves(v: unknown, path: (string | number)[] = []): Leaf[] {
	if (typeof v === "string" && !HEX.test(v) && !DECIMAL.test(v)) {
		const bytes = Buffer.from(v, "base64")
		if (bytes.length === 0 || bytes.toString("base64") !== v || bytes.length % 32 !== 0)
			throw new Error(`unscanned leaf ${path.join(".")}`)
		return Array.from({ length: bytes.length / 32 }, (_, word) => ({ path, word }))
	}
	if (v === null || typeof v !== "object") return [{ path }]
	return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, Array.isArray(v) ? Number(k) : k]))
}

/** `wire` with `leaf` changed to another value of its kind: a word in its last byte, re-encoded to the same length. */
function mutated(wire: unknown, { path, word }: Leaf): unknown {
	const copy = structuredClone(wire) as Record<string | number, unknown>
	let at = copy
	for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, unknown>
	const k = path.at(-1)!
	const v = at[k]
	if (typeof v === "number") at[k] = v + 1
	else if (typeof v === "boolean") at[k] = !v
	else if (typeof v === "string" && word !== undefined) {
		const bytes = Buffer.from(v, "base64")
		const last = word * 32 + 31
		bytes.writeUInt8(bytes.readUInt8(last) ^ 1, last)
		at[k] = bytes.toString("base64")
	} else if (typeof v === "string" && DECIMAL.test(v)) at[k] = (BigInt(v) + 1n).toString()
	else if (typeof v === "string") at[k] = v.slice(0, -1) + (v.at(-1) === "0" ? "1" : "0")
	return copy
}

/** A field the policy signs over without reading: the portal checks the checkpoint against the archive itself. */
const UNREAD = new Set(["checkpointNumber"])

describe("settle policy properties", () => {
	let w: SettleWorld
	beforeAll(async () => {
		w = await settleWorld(CORE)
	})

	it("co-signs the same exit under the next checkpoint's archive, which still holds T", async () => {
		expect(await refusalOf(await nextCheckpoint(w))).toBeUndefined()
	})

	it("co-signs with the registration proven from a later block, whose L1→L2 tree has grown", async () => {
		const later = await nextCheckpoint(w, { registrationInNext: true })
		expect(later.reg.leaf.siblingPath).not.toEqual(w.request.reg.leaf.siblingPath)
		expect(await refusalOf(later)).toBeUndefined()
	})

	const multiset = "co-signs exactly when T sends the exit's message no more often than S1 lists it, wherever it sits"
	const counts = propertyParams(import.meta.url, multiset, 30, 30_000)
	it(
		multiset,
		async () => {
			// Each entry of `inT` and `inS1` is the exit's message (true) or another one, so S1's copies sit anywhere in its list.
			const count = (xs: boolean[], exit: boolean) => xs.filter((x) => x === exit).length
			const layout = fc.record({
				inT: fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }).filter((xs) => xs.includes(true)),
				inS1: fc.array(fc.boolean(), { maxLength: 5 }).filter((xs) => count(xs, true) <= 3 && count(xs, false) <= 2),
				pick: fc.nat(),
			})
			await fc.assert(
				fc.asyncProperty(layout, async ({ inT, inS1, pick }) => {
					const world = await settleWorld(CORE, {
						messages: (exit) => inT.map((isExit, i) => (isExit ? exit : new Fr(BigInt(100 + i)))),
						exits: (exit) => inS1.map((isExit, i) => (isExit ? exit : new Fr(BigInt(200 + i)))),
					})
					const copies = inT.flatMap((isExit, i) => (isExit ? [i] : []))
					const indexInTx = copies[pick % copies.length]!
					const expected = copies.length <= count(inS1, true) ? undefined : "S2_EXIT_COUNT"
					expect(await refusalOf({ ...world.request, indexInTx })).toBe(expected)
				}),
				counts.fc,
			)
		},
		counts.testTimeout,
	)

	/**
	 * The policy's verdict on `wire` changed at each leaf of `at`: refused at the schema, a settle code, or `undefined`. Only the
	 * schema's own throws (its bounded arrays throw before they parse) count as the schema's refusal.
	 */
	async function verdictOn(wire: unknown, at: Leaf[]) {
		let changed = wire
		for (const leaf of at) changed = mutated(changed, leaf)
		let parsed: Awaited<ReturnType<typeof SettleRequestV2Schema.safeParseAsync>>
		try {
			parsed = await SettleRequestV2Schema.safeParseAsync(changed)
		} catch {
			return "schema"
		}
		return parsed.success ? refusalOf(parsed.data) : "schema"
	}

	it("scans each word of a base64 buffer, and throws on a wire string it cannot change in kind", () => {
		expect(leaves({ w: Buffer.alloc(64).toString("base64") })).toEqual([
			{ path: ["w"], word: 0 },
			{ path: ["w"], word: 1 },
		])
		for (const v of ["", "AAA=", "not base64"]) expect(() => leaves({ v })).toThrow("unscanned leaf v")
	})

	it("refuses each one-field change to an honest request with a settle code", async () => {
		const wire = JSON.parse(jsonStringify(w.request))
		const read = leaves(wire).filter((l) => !UNREAD.has(String(l.path[0])))
		const verdicts = await Promise.all(read.map((l) => verdictOn(wire, [l])))
		const settled = new Set<unknown>(SETTLE_REFUSALS)
		expect(read.flatMap((l, i) => (settled.has(verdicts[i]) ? [] : [[nameOf(l), verdicts[i]]]))).toEqual([])
		expect(await verdictOn(wire, [{ path: ["checkpointNumber"] }])).toBeUndefined()
	})

	const fewFields = "refuses any change to one to three fields of an honest request"
	const changes = propertyParams(import.meta.url, fewFields, 60, 30_000)
	it(
		fewFields,
		async () => {
			const wire = JSON.parse(jsonStringify(w.request))
			const read = leaves(wire).filter((l) => !UNREAD.has(String(l.path[0])))
			const picked = fc.uniqueArray(fc.constantFrom(...read), { minLength: 1, maxLength: 3 })
			await fc.assert(
				fc.asyncProperty(picked, async (chosen) => {
					expect(SETTLE_REFUSALS).toContain(await verdictOn(wire, chosen))
				}),
				changes.fc,
			)
		},
		changes.testTimeout,
	)
})
