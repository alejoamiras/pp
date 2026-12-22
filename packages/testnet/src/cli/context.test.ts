import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { PublicClient } from "viem"
import { expect, test } from "vitest"
import { parseDeployment, requireSections } from "../schema"
import { expectedRollupOf, openContextOf } from "./context"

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

test("the checks before opening hold the implementation to the standalone registry the bridge pins, and to none without a pin", () => {
	const file = resolve(import.meta.dirname, "../../deployments/testnet-own.json")
	const d = requireSections(parseDeployment(JSON.parse(readFileSync(file, "utf8"))), ["pool", "bridge", "expected"])
	const pin = {
		teeRegistry: `0x${"a1".repeat(20)}` as const,
		pcr0Hash: `0x${"5e".repeat(32)}` as const,
		teeL2Recipient: `0x${"0b".repeat(32)}` as const,
	}
	expect(openContextOf({ ...d, bridge: { ...d.bridge, ...pin } }, {} as PublicClient, {}).expected.teeRegistry).toBe(pin.teeRegistry)
	expect(openContextOf(d, {} as PublicClient, {}).expected.teeRegistry).toBeUndefined()
})

// A field swapped or dropped would hold deploy's node and open's checks to a contract the file does not approve.
test("deploy and open hold the node to the file's own registry, rollup, Inbox, Outbox and rollup version", () => {
	const file = resolve(import.meta.dirname, "../../deployments/testnet-own.json")
	const d = parseDeployment(JSON.parse(readFileSync(file, "utf8")))
	const [l1Registry, rollup, inbox, outbox] = (["a1", "a2", "a3", "a4"] as const).map((b) => `0x${b.repeat(20)}` as const)
	const network = { ...d.network, l1Registry, rollup, inbox, outbox, rollupVersion: 5 }
	expect(expectedRollupOf({ ...d, network })).toEqual({ l1Registry, rollup, inbox, outbox, rollupVersion: 5n })
})
