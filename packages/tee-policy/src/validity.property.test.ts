import { readFileSync } from "node:fs"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { loadContractArtifact } from "@aztec-labs/stdlib/abi"
import * as fc from "fast-check"
import { beforeAll, describe, expect, it } from "vitest"
import { propertyParams } from "../../../vitest.base"
import { claimsWorld } from "../fixtures/claims-world"
import { DECIMAL, HEX, type Leaf, leaves, slotOf } from "../fixtures/wire"
import { ValidityRefusedError } from "./refusals"
import { ValidityRequestV1Schema } from "./requests"
import { checkValidity } from "./validity"

const artifact = (path: string) =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

/** Another value of `v`'s wire kind, from anywhere in that kind's range: a word, a decimal, a re-cased or new hex string. */
function anyLike(v: unknown, word: number | undefined): fc.Arbitrary<unknown> {
	if (typeof v === "number") return fc.oneof(fc.integer(), fc.constantFrom(0, -1, 2 ** 53, Number.MAX_SAFE_INTEGER))
	if (typeof v === "boolean") return fc.boolean()
	if (typeof v !== "string") return fc.constant(v)
	if (word !== undefined) {
		return fc.uint8Array({ minLength: 32, maxLength: 32 }).map((w) => {
			const bytes = Buffer.from(v, "base64")
			bytes.set(w, word * 32)
			return bytes.toString("base64")
		})
	}
	if (DECIMAL.test(v)) return fc.bigInt({ min: 0n, max: 2n ** 256n - 1n }).map(String)
	if (!HEX.test(v)) return fc.constantFrom("claims", "screened", "ragequit")
	const digits = v.length - 2
	const recased = fc
		.array(fc.boolean(), { minLength: digits, maxLength: digits })
		.map((up) => `0x${[...v.slice(2)].map((c, i) => (up[i] ? c.toUpperCase() : c.toLowerCase())).join("")}`)
	const fresh = fc.stringMatching(new RegExp(`^[0-9a-fA-F]{${digits}}$`)).map((h) => `0x${h}`)
	return fc.oneof(recased, fresh)
}

describe("validity policy properties", () => {
	let wire: unknown
	let at: Leaf[]
	beforeAll(async () => {
		const classes = {
			hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
			token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
		}
		wire = JSON.parse(jsonStringify((await claimsWorld(classes, 2)).request))
		at = leaves(wire, [], new Set(["kind"]))
	})

	const name = "signs or refuses every request the schema takes, and throws nothing else"
	const runs = propertyParams(import.meta.url, name, 150, 120_000)
	it(
		name,
		async () => {
			const change = fc.nat().chain((i) => {
				const leaf = at[i % at.length]!
				return anyLike(slotOf(wire, leaf.path).value, leaf.word).map((value) => ({ leaf, value }))
			})
			await fc.assert(
				fc.asyncProperty(fc.array(change, { minLength: 1, maxLength: 3 }), async (changes) => {
					const changed = structuredClone(wire)
					for (const { leaf, value } of changes) slotOf(changed, leaf.path).set(value)
					let parsed: Awaited<ReturnType<typeof ValidityRequestV1Schema.safeParseAsync>>
					try {
						parsed = await ValidityRequestV1Schema.safeParseAsync(changed)
					} catch {
						return
					}
					if (!parsed.success) return
					const thrown = await checkValidity(parsed.data).then(
						() => undefined,
						(e: unknown) => e,
					)
					if (thrown !== undefined && !(thrown instanceof ValidityRefusedError)) throw thrown
				}),
				runs.fc,
			)
		},
		runs.testTimeout,
	)

	it("reaches every leaf of the claims request, the anchor's and each witness's words included", () => {
		const names = at.map((l) => l.path.join("."))
		expect(names).toContain("anchor.globalVariables.timestamp")
		expect(names).toContain("core.portal")
		expect(at.some((l) => l.path.join(".") === "claims.0.message" && l.word === 0)).toBe(true)
	})
})
