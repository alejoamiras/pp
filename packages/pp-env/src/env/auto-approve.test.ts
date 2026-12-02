import { expect, test } from "bun:test"
import { privateKeyToAccount } from "viem/accounts"
import { autoPostmanKey } from "./auto-approve.ts"
import { ANVIL_ACCOUNTS, anvilKey } from "./harness/anvil.ts"

const address = (key: `0x${string}`) => privateKeyToAccount(key).address

test("each deployer's postman is its own, and no index of the funded path signs as one", () => {
	const deployers = Array.from({ length: ANVIL_ACCOUNTS }, (_, i) => i)
	const postmen = deployers.map((i) => address(autoPostmanKey(i)))
	expect(new Set(postmen).size).toBe(deployers.length)
	const funded = new Set(Array.from({ length: 2 * ANVIL_ACCOUNTS }, (_, i) => address(anvilKey(i))))
	expect(postmen.filter((p) => funded.has(p))).toEqual([])
})
