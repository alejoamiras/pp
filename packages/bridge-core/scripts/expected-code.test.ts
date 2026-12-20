import { describe, expect, it } from "vitest"
import { type Artifact, CHECKED, expectedCodeOf } from "./expected-code"

const registry = CHECKED.find((c) => c.name === "TeeRegistry") as (typeof CHECKED)[number]
const mock = CHECKED.find((c) => c.name === "MockCertManager") as (typeof CHECKED)[number]
const ast = {
	nodes: [
		{ nodeType: "ContractDefinition", nodes: [{ nodeType: "VariableDeclaration", mutability: "immutable", id: 7, name: "PCR0_HASH" }] },
	],
}

/** An artifact for `c` whose 40-byte runtime code reads immutable node 7 at byte 4. */
function artifact(
	c: (typeof CHECKED)[number],
	over: Partial<NonNullable<Artifact["deployedBytecode"]>> = {},
	extra: Partial<Artifact> = {},
): Artifact {
	return {
		rawMetadata: JSON.stringify({ settings: { compilationTarget: { [c.source]: c.name } } }),
		ast,
		deployedBytecode: {
			object: `0x${"ab".repeat(40)}`,
			immutableReferences: { 7: [{ start: 4, length: 32 }] },
			linkReferences: {},
			...over,
		},
		...extra,
	}
}

describe("expectedCodeOf", () => {
	it("names each immutable from the AST, records where the code reads it, and marks a mock local-only", () => {
		const got = expectedCodeOf(artifact(registry), registry)
		expect(got).toMatchObject({ length: 40, immutables: { PCR0_HASH: [[4, 32]] } })
		expect(got.localOnly).toBeUndefined()
		expect(expectedCodeOf(artifact(mock), mock).localOnly).toBe(true)
		const named = (name: string) => ({
			nodes: [{ nodeType: "ContractDefinition", nodes: [{ nodeType: "VariableDeclaration", mutability: "immutable", id: 7, name }] }],
		})
		expect(expectedCodeOf(artifact(registry, {}, { ast: named("toString") }), registry).immutables).toEqual({ toString: [[4, 32]] })
	})

	it("refuses another contract's artifact, no code, a linked library, no AST, an unnamed immutable or a read that is not one word", () => {
		const other = JSON.stringify({ settings: { compilationTarget: { "src/Other.sol": "TeeRegistry" } } })
		expect(() => expectedCodeOf(artifact(registry, {}, { rawMetadata: other }), registry)).toThrow(/not this contract's/)
		expect(() => expectedCodeOf(artifact(registry, { object: "0x" }), registry)).toThrow(/no runtime code/)
		expect(() => expectedCodeOf(artifact(registry, { linkReferences: { "src/L.sol": {} } }), registry)).toThrow(/links a library/)
		expect(() => expectedCodeOf(artifact(registry, {}, { ast: undefined }), registry)).toThrow(/no AST/)
		expect(() => expectedCodeOf(artifact(registry, { immutableReferences: { 8: [{ start: 4, length: 32 }] } }), registry)).toThrow(
			/not named/,
		)
		expect(() => expectedCodeOf(artifact(registry, { immutableReferences: { 7: [{ start: 4, length: 20 }] } }), registry)).toThrow(
			/not one word/,
		)
	})

	it("refuses two immutables of one name, whose ranges one entry could not hold apart", () => {
		const twice = {
			nodes: [
				...ast.nodes,
				{
					nodeType: "ContractDefinition",
					nodes: [{ nodeType: "VariableDeclaration", mutability: "immutable", id: 9, name: "PCR0_HASH" }],
				},
			],
		}
		const refs = { 7: [{ start: 4, length: 32 }], 9: [{ start: 40, length: 32 }] }
		const over = { object: `0x${"ab".repeat(80)}`, immutableReferences: refs }
		expect(() => expectedCodeOf(artifact(registry, over, { ast: twice }), registry)).toThrow(/two immutables named PCR0_HASH/)
	})
})
