import { readFileSync } from "node:fs"
import { join } from "node:path"
import { decodeFunctionSignature } from "@aztec-labs/stdlib/abi"
import { describe, expect, test } from "vitest"
import { labelledTokenArtifact } from "../src/index"

// The stub cannot import the token (the token's tests import the stub), so it calls through raw
// signatures; a drift there makes every stub call revert on a selector no function has.
const stubSource = readFileSync(join(import.meta.dirname, "../../../contracts/bridge/aztec/bridge_stub/src/main.nr"), "utf8")
const stubSignatures = [...stubSource.matchAll(/from_signature\("([^"]+)"\)/g)].map((m) => m[1] as string)

const tokenFunctions = [...labelledTokenArtifact.functions, ...labelledTokenArtifact.nonDispatchPublicFunctions]

describe("bridge stub selectors", () => {
	test("finds the four the stub calls", () => {
		expect(stubSignatures.map((s) => s.slice(0, s.indexOf("("))).sort()).toEqual([
			"burn_checked_for_exit",
			"burn_for_exit",
			"burn_public_for_exit",
			"mint_from_bridge",
		])
	})

	test.each(stubSignatures)("%s matches the token's ABI", (signature) => {
		const name = signature.slice(0, signature.indexOf("("))
		const fn = tokenFunctions.find((f) => f.name === name)
		expect(fn && decodeFunctionSignature(fn.name, fn.parameters)).toBe(signature)
	})
})
