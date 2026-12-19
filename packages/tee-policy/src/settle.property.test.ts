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

/** The wire leaves of a request: every string, number and boolean, with its path. */
function leaves(v: unknown, path: (string | number)[] = []): (string | number)[][] {
	if (v === null || typeof v !== "object") return [path]
	return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, Array.isArray(v) ? Number(k) : k]))
}

/** `wire` with the leaf at `path` changed to another value of its kind. */
function mutated(wire: unknown, path: (string | number)[]): unknown {
	const copy = structuredClone(wire) as Record<string | number, unknown>
	let at = copy
	for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, unknown>
	const k = path.at(-1)!
	const v = at[k]
	if (typeof v === "number") at[k] = v + 1
	else if (typeof v === "boolean") at[k] = !v
	else if (typeof v === "string" && /^\d+$/.test(v)) at[k] = (BigInt(v) + 1n).toString()
	else if (typeof v === "string" && v.length > 0) at[k] = v.slice(0, -1) + (v.at(-1) === "0" ? "1" : "0")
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
			// Each entry of `inT` is the exit's message (true) or another one; S1 lists the exit `inS1` times among others.
			const layout = fc.record({
				inT: fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }).filter((xs) => xs.includes(true)),
				inS1: fc.integer({ min: 0, max: 3 }),
				otherInS1: fc.integer({ min: 0, max: 2 }),
				pick: fc.nat(),
			})
			await fc.assert(
				fc.asyncProperty(layout, async ({ inT, inS1, otherInS1, pick }) => {
					const others = (n: number, from: number) => Array.from({ length: n }, (_, i) => new Fr(BigInt(from + i)))
					const world = await settleWorld(CORE, {
						messages: (exit) => inT.map((isExit, i) => (isExit ? exit : new Fr(BigInt(100 + i)))),
						exits: (exit) => [...others(otherInS1, 200), ...Array.from({ length: inS1 }, () => exit)],
					})
					const copies = inT.flatMap((isExit, i) => (isExit ? [i] : []))
					const indexInTx = copies[pick % copies.length]!
					const expected = copies.length <= inS1 ? undefined : "S2_EXIT_COUNT"
					expect(await refusalOf({ ...world.request, indexInTx })).toBe(expected)
				}),
				counts.fc,
			)
		},
		counts.testTimeout,
	)

	/** The policy's verdict on `wire` changed at `paths`: refused at the schema, a settle code, or `undefined`. */
	async function verdictOn(wire: unknown, paths: (string | number)[][]) {
		let changed = wire
		for (const path of paths) changed = mutated(changed, path)
		try {
			const result = await SettleRequestV2Schema.safeParseAsync(changed)
			return result.success ? await refusalOf(result.data) : "schema"
		} catch {
			return "schema"
		}
	}

	it("refuses each one-field change to an honest request, at the schema or with a settle code", async () => {
		const wire = JSON.parse(jsonStringify(w.request))
		const paths = leaves(wire).filter((p) => !UNREAD.has(String(p[0])))
		const verdicts = await Promise.all(paths.map((p) => verdictOn(wire, [p])))
		expect(paths.filter((_, i) => verdicts[i] === undefined)).toEqual([])
		expect(await verdictOn(wire, [["checkpointNumber"]])).toBeUndefined()
	})

	const fewFields = "refuses any change to one to three fields of an honest request"
	const changes = propertyParams(import.meta.url, fewFields, 60, 30_000)
	it(
		fewFields,
		async () => {
			const wire = JSON.parse(jsonStringify(w.request))
			const paths = leaves(wire).filter((p) => !UNREAD.has(String(p[0])))
			const picked = fc.uniqueArray(fc.constantFrom(...paths), { minLength: 1, maxLength: 3 })
			await fc.assert(
				fc.asyncProperty(picked, async (chosen) => {
					expect(["schema", ...SETTLE_REFUSALS]).toContain(await verdictOn(wire, chosen))
				}),
				changes.fc,
			)
		},
		changes.testTimeout,
	)
})
