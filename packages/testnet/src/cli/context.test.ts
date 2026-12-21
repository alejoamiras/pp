import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { PublicClient } from "viem"
import { expect, test } from "vitest"
import { parseDeployment, requireSections } from "../schema"
import { openContextOf } from "./context"

// `checkTokens` skips a portal without its L2 token, so dropping it would silently skip the hub's token and portal reads.
test("the checks before opening get the file's token for its portal", () => {
	const file = resolve(import.meta.dirname, "../../deployments/testnet-own.json")
	const d = requireSections(parseDeployment(JSON.parse(readFileSync(file, "utf8"))), ["pool", "bridge", "expected"])
	expect(openContextOf(d, {} as PublicClient, {}).portals).toEqual([
		{ asset: d.pool.asset, portal: d.bridge.portal, l2Token: d.bridge.token },
	])
})

test("the checks before opening get the record's registry arguments and the ASP key and window the file expects", () => {
	const file = resolve(import.meta.dirname, "../../deployments/testnet-own.json")
	const d = requireSections(parseDeployment(JSON.parse(readFileSync(file, "utf8"))), ["pool", "bridge", "expected"])
	const asp = { aspSigner: `0x${"a5".repeat(20)}` as const, aspWindowSec: 900 }
	const registryArgs = { admin: d.expected.l2Deployer, poster: d.expected.botPoster, birthIntake: d.expected.birthIntake, ...asp }
	const ctx = openContextOf({ ...d, expected: { ...d.expected, ...asp }, bridge: { ...d.bridge, registryArgs } }, {} as PublicClient, {})
	expect([ctx.registryArgs, ctx.expected.asp]).toEqual([registryArgs, asp])
	expect(openContextOf(d, {} as PublicClient, {}).expected.asp).toBeUndefined()
})
