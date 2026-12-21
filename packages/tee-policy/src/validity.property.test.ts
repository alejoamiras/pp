import { readFileSync } from "node:fs"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { loadContractArtifact } from "@aztec-labs/stdlib/abi"
import * as fc from "fast-check"
import { beforeAll, describe, expect, it } from "vitest"
import { propertyParams } from "../../../vitest.base"
import { claimsWorld, withEveryPart } from "../fixtures/claims-world"
import { ragequitWorld } from "../fixtures/ragequit-world"
import { screenedWorld } from "../fixtures/screened-world"
import { DECIMAL, HEX, type Leaf, leaves, nameOf, slotOf } from "../fixtures/wire"
import { ValidityRefusedError } from "./refusals"
import { ValidityRequestV1Schema } from "./requests"
import { checkValidity } from "./validity"

const artifact = (path: string) =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

/** One leaf's new value; in a witness buffer, the 32 bytes of one word, spliced into the buffer as it stands by then. */
type Change = { leaf: Leaf; value: unknown }
/** A part's list losing or repeating an element, or the optional ASP part left out; made after every leaf change. */
type Resize = { path: string[]; op: "drop" | "repeat" | "omit"; at: number }
type Base = { wire: unknown; at: Leaf[]; resizes: Omit<Resize, "at">[] }

const NAMES = ["claims", "screened", "ragequit"]
const wordOf = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex")
const hexOf = (digits: number, n: bigint) => `0x${n.toString(16).padStart(digits, "0")}`

/** The values at the edges of `v`'s wire kind: zero, all ones, the field modulus and the one below, a tree's last leaf and the next. */
function edgesOf(v: unknown, leaf: Leaf): unknown[] {
	if (typeof v === "number") return [0, -1, 2 ** 32, 2 ** 53, Number.MAX_SAFE_INTEGER]
	if (typeof v !== "string") return []
	if (leaf.word !== undefined) {
		const height = BigInt(Buffer.from(v, "base64").length / 32 - 1)
		const index = leaf.word === 0 ? [2n ** height - 1n, 2n ** height] : []
		return [0n, 2n ** 256n - 1n, Fr.MODULUS - 1n, Fr.MODULUS, ...index].map(wordOf)
	}
	if (DECIMAL.test(v)) return [-1n, 0n, 2n ** 64n - 1n, 2n ** 64n, 2n ** 128n, Fr.MODULUS - 1n, Fr.MODULUS, 2n ** 256n].map(String)
	if (!HEX.test(v)) return [v, ...NAMES]
	const digits = v.length - 2
	const field = digits === 64 ? [Fr.MODULUS - 1n, Fr.MODULUS] : []
	return [...[0n, 16n ** BigInt(digits) - 1n, ...field].map((n) => hexOf(digits, n)), `0x${v.slice(2).toUpperCase()}`]
}

/** Another value of `v`'s wire kind, from anywhere in that kind's range or past it: a word, an integer, a re-cased or new hex string. */
function randomLike(v: unknown, leaf: Leaf): fc.Arbitrary<unknown> {
	if (typeof v === "number") return fc.integer()
	if (typeof v === "boolean") return fc.boolean()
	if (typeof v !== "string") return fc.constant(v)
	if (leaf.word !== undefined) return fc.uint8Array({ minLength: 32, maxLength: 32 })
	if (DECIMAL.test(v)) return fc.bigInt({ min: -(2n ** 260n), max: 2n ** 260n }).map(String)
	if (!HEX.test(v)) return fc.constantFrom(v, ...NAMES)
	const digits = v.length - 2
	const recased = fc
		.array(fc.boolean(), { minLength: digits, maxLength: digits })
		.map((up) => `0x${[...v.slice(2)].map((c, i) => (up[i] ? c.toUpperCase() : c.toLowerCase())).join("")}`)
	const fresh = fc.stringMatching(new RegExp(`^[0-9a-fA-F]{${digits}}$`)).map((h) => `0x${h}`)
	return fc.oneof(recased, fresh)
}

const anyLike = (v: unknown, leaf: Leaf): fc.Arbitrary<unknown> => {
	const edges = edgesOf(v, leaf)
	return edges.length === 0 ? randomLike(v, leaf) : fc.oneof(fc.constantFrom(...edges), randomLike(v, leaf))
}

function apply(wire: unknown, { leaf, value }: Change): void {
	const slot = slotOf(wire, leaf.path)
	if (leaf.word === undefined) {
		slot.set(value)
		return
	}
	const bytes = Buffer.from(slot.value as string, "base64")
	bytes.set(value as Uint8Array, leaf.word * 32)
	slot.set(bytes.toString("base64"))
}

function resize(wire: unknown, { path, op, at }: Resize): void {
	const slot = slotOf(wire, path)
	if (op === "omit") {
		slot.set(undefined)
		return
	}
	const list = slot.value
	if (!Array.isArray(list) || list.length === 0) return
	const i = at % list.length
	slot.set([...list.slice(0, i), ...(op === "repeat" ? [list[i], structuredClone(list[i])] : []), ...list.slice(i + 1)])
}

/**
 * What the enclave makes of `wire`: `unparsed` (the codec refuses a parse that fails or throws as malformed), `signed`,
 * or the refusal's code. Anything else `checkValidity` throws is rethrown.
 */
async function outcome(wire: unknown): Promise<string> {
	const parsed = await ValidityRequestV1Schema.safeParseAsync(wire).catch(() => undefined)
	if (!parsed?.success) return "unparsed"
	return checkValidity(parsed.data).then(
		() => "signed",
		(e: unknown) => {
			if (e instanceof ValidityRefusedError) return e.code
			throw e
		},
	)
}

/** The outcomes of `b` with each edge value at each leaf, one change at a time; a raw throw names its change. */
async function sweep(key: string, b: Base): Promise<Set<string>> {
	const seen = new Set<string>()
	// A witness's later siblings parse and hash as its first does.
	for (const leaf of b.at.filter((l) => (l.word ?? 0) <= 1)) {
		for (const value of edgesOf(slotOf(b.wire, leaf.path).value, leaf)) {
			const changed = structuredClone(b.wire)
			apply(changed, { leaf, value })
			const shown = value instanceof Uint8Array ? Buffer.from(value).toString("hex") : String(value)
			seen.add(
				await outcome(changed).catch((e: unknown) => {
					throw new Error(`${key} ${nameOf(leaf)} = ${shown}: ${e}`)
				}),
			)
		}
	}
	return seen
}

function baseOf(wire: unknown): Base {
	const at = leaves(wire, [], new Set(["kind"]))
	const hasAsp = slotOf(wire, ["asp"]).value !== undefined
	const lists = [["claims"], ["outputs"], ["spends"], ["exits"], ...(hasAsp ? [["asp", "members"]] : [])]
	const resizes = lists.flatMap((path) => (["drop", "repeat"] as const).map((op) => ({ path, op })))
	return { wire, at, resizes: hasAsp ? [...resizes, { path: ["asp"], op: "omit" as const }] : resizes }
}

describe("validity policy properties", () => {
	const bases: Record<string, Base> = {}
	beforeAll(async () => {
		const classes = {
			hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
			token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
		}
		const w = await claimsWorld(classes, 2)
		bases.claims = baseOf(JSON.parse(jsonStringify(w.request)))
		bases.everyPart = baseOf(JSON.parse(jsonStringify(await withEveryPart(w))))
		bases.ragequit = baseOf(JSON.parse(jsonStringify((await ragequitWorld(classes)).request)))
		bases.screened = baseOf(JSON.parse(jsonStringify((await screenedWorld(classes, { shape: "pairExit" })).request)))
	})

	const cases = [
		["claims", "a claims request"],
		["everyPart", "a request with a spend, an exit and an ASP part"],
		["ragequit", "a ragequit"],
		["screened", "a screened pair exit"],
	] as const
	for (const [key, base] of cases) {
		const name = `signs or refuses every request the schema takes near ${base}, and throws nothing else`
		const runs = propertyParams(import.meta.url, name, 150, 120_000)
		it(
			name,
			async () => {
				const b = bases[key]!
				const change = fc.nat().chain((i) => {
					const leaf = b.at[i % b.at.length]!
					return anyLike(slotOf(b.wire, leaf.path).value, leaf).map((value): Change => ({ leaf, value }))
				})
				const sized = fc.record({ r: fc.constantFrom(...b.resizes), at: fc.nat() }).map(({ r, at }): Resize => ({ ...r, at }))
				await fc.assert(
					fc.asyncProperty(
						fc.array(change, { minLength: 1, maxLength: 3 }),
						fc.array(sized, { maxLength: 2 }),
						async (changes, sizes) => {
							const changed = structuredClone(b.wire)
							for (const c of changes) apply(changed, c)
							for (const s of sizes.toSorted((x, y) => Number(x.op === "omit") - Number(y.op === "omit"))) resize(changed, s)
							await outcome(changed)
						},
					),
					runs.fc,
				)
			},
			runs.testTimeout,
		)
	}

	// Each base names outcomes its sweep must reach, so a sweep that stops reaching a stage fails here.
	const reached: Record<string, string[]> = {
		screened: [
			"signed",
			"unparsed",
			"S1_SCREENED_CLASS",
			"S1_ASP_RECORD",
			"S1_ASP_SIGNATURE",
			"S1_ASP_STALE",
			"S1_ASP_PATH",
			"S1_ASP_NOT_MEMBER",
			"S1_UNBALANCED",
			"S1_EXIT_PAYEE",
		],
		claims: ["signed", "unparsed", "S1_LINK_REGISTER", "S1_CLAIM_MESSAGE", "S1_CLAIM_OUTPUT"],
		everyPart: ["unparsed", "S1_KIND_PARTS"],
		ragequit: [
			"signed",
			"unparsed",
			"S1_BINDER",
			"S1_INPUT_TX",
			"S1_INPUT_SIGNER",
			"S1_INPUT_NOTE",
			"S1_INPUT_ANCHOR",
			"S1_RAGEQUIT_OWNER",
			"S1_UNBALANCED",
			"S1_EXIT_PAYEE",
		],
	}
	it("signs or refuses every request one edge value away from any base, reaching each stage", async () => {
		for (const [key, b] of Object.entries(bases)) {
			const seen = await sweep(key, b)
			for (const o of reached[key]!) expect(seen, `${key} reaches ${o}`).toContain(o)
		}
	}, 300_000)

	it("reaches every leaf of every base: each witness's words, the spends' headers and keys, and an ancestor relation's witness", () => {
		const names = (key: string) => bases[key]!.at.map(nameOf)
		expect(names("claims")).toEqual(expect.arrayContaining(["anchor.globalVariables.timestamp", "core.portal", "claims.0.message#0"]))
		expect(names("everyPart")).toEqual(
			expect.arrayContaining([
				"spends.0.creation.tx.txEffectsHints.txBlockHeader.globalVariables.timestamp",
				"spends.0.creation.s1Anchor.header.globalVariables.timestamp",
				"spends.1.creation.tx.anchorRelation.archiveMembershipWitness#0",
				"spends.0.owner",
				"asp.liveness.signature",
				"exits.0.payee",
			]),
		)
		expect(names("ragequit")).toEqual(
			expect.arrayContaining([
				"spends.0.binder.nhkM",
				"spends.0.creation.reg.leaf#0",
				"spends.0.creation.s1Anchor.siblingPath.0",
				"outputs.0.owner",
			]),
		)
	})
})
