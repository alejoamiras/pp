import { readFileSync } from "node:fs"
import { join } from "node:path"
import { decodeFunctionSignature } from "@aztec-labs/stdlib/abi"
import { describe, expect, test } from "vitest"
import { labelledTokenArtifact } from "../src/index"
import { clean, part } from "./noir-source"

// The stub cannot import the token (the token's tests import the stub), so it calls through raw
// selectors; a drift makes a call revert on a selector no function has, or reach another function.
const stub = clean(readFileSync(join(import.meta.dirname, "../../../contracts/bridge/aztec/bridge_stub/src/main.nr"), "utf8"))

// Each stub entry point and the token functions it calls, in order, each with the kind of call it takes.
const CALLS = {
	mint: [["mint_from_bridge", "private"]],
	mint_with_validity: [
		["mint_from_bridge", "private"],
		["emit_validity", "private"],
	],
	mint_two_with_validity: [["mint_from_bridge", "private"]],
	ragequit: [["burn_for_exit", "private"]],
	exit_checked: [["burn_checked_for_exit", "private"]],
	ragequit_public: [["burn_public_for_exit", "public"]],
} as const
const called = new Map(Object.values(CALLS).flatMap((calls) => calls.map(([fn, kind]) => [fn, kind] as const)))

// `global NAME: FunctionSelector = comptime { FunctionSelector::from_signature("…") };`, the string as
// `clean` hex-encodes it.
const SELECTOR = /\bglobal ([A-Z_]+): FunctionSelector = comptime \{ ?FunctionSelector::from_signature\( ?"x([0-9a-f]*)" ?,? ?\) ?\};/g
const selectors = new Map([...stub.matchAll(SELECTOR)].map((m) => [m[1] as string, Buffer.from(m[2] as string, "hex").toString("utf8")]))

const tokenFunctions = [...labelledTokenArtifact.functions, ...labelledTokenArtifact.nonDispatchPublicFunctions]

describe("bridge stub selectors", () => {
	test("are one global per token function the stub calls, each named for it, and the stub's only calls", () => {
		expect([...selectors.keys()].sort()).toEqual([...called.keys()].map((fn) => fn.toUpperCase()).sort())
		expect(stub.match(/\bFunctionSelector::/g)).toHaveLength(selectors.size)
		expect(stub.match(/\b(static_)?call_(private|public)_function\w*\b/g)).toHaveLength(Object.values(CALLS).flat().length)
	})

	test.each(Object.entries(CALLS))("%s makes exactly its calls to the token, in order", (entry, calls) => {
		const body = part(stub, entry, "{") ?? ""
		const made = [...body.matchAll(/\bcall_(private|public)_function\( ?\w+ ?, ?(\w+) ?,/g)].map((c) => [c[1], c[2]])
		expect(made).toEqual(calls.map(([fn, kind]) => [kind, fn.toUpperCase()]))
	})

	test.each([...called])("%s is called by its ABI signature, as the ABI says it is called", (fn, kind) => {
		const abi = tokenFunctions.find((f) => f.name === fn)
		expect(abi).toMatchObject({ functionType: kind, isOnlySelf: false, isInitializer: false })
		expect(abi && decodeFunctionSignature(abi.name, abi.parameters)).toBe(selectors.get(fn.toUpperCase()))
	})
})
