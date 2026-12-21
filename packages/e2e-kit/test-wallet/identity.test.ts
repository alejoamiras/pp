import { describe, expect, it } from "vitest"
import { identityOf } from "./identity"

const evm = (n: number) => `0x${n.toString(16).padStart(40, "0")}`
const aztec = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

const SANDBOX = { nodeUrl: "http://127.0.0.1:8080", l1ChainId: 31337, rollupVersion: 7 }
const LINK = {
	pool: { asset: evm(5) },
	bridge: {
		factory: evm(6),
		portal: evm(7),
		hub: aztec(8),
		token: aztec(9),
		registry: aztec(10),
		registryArgs: { admin: aztec(18), poster: aztec(11), birthIntake: aztec(12), aspSigner: evm(19), aspWindowSec: 900 },
		teeRegistry: evm(15),
		teeL2Recipient: aztec(17),
	},
}
const TEE = {
	deployment: { chainId: 31337, factory: evm(6), portal: evm(7), asset: evm(5), hub: aztec(8), poolVault: evm(1) },
	pin: { teeRegistry: evm(15), pcr0Hash: aztec(16), teeL2Recipient: aztec(17) },
}
const STACK = { ...SANDBOX, l1Rpc: "http://127.0.0.1:8545", tee: TEE, link: LINK, policy: true }
const ORIGIN = "http://127.0.0.1:5173"

describe("identityOf", () => {
	it("takes a policy stack's handle whole, and a sandbox's with no link and no policy", () => {
		expect(identityOf(JSON.parse(JSON.stringify(STACK)), `${ORIGIN}/`)).toStrictEqual({ ...STACK, appOrigin: ORIGIN })
		expect(identityOf(SANDBOX, ORIGIN)).toStrictEqual({
			...SANDBOX,
			appOrigin: ORIGIN,
			l1Rpc: null,
			tee: null,
			link: null,
			policy: false,
		})
	})

	const bridge = (patch: object) => ({ ...STACK, link: { ...LINK, bridge: { ...LINK.bridge, ...patch } } })
	it.each([
		["an address of the wrong width", bridge({ hub: evm(8) }), /link\.bridge\.hub is not a 32-byte/],
		["a field the link does not carry", bridge({ deployBlock: "2" }), /link\.bridge has an unknown field "deployBlock"/],
		["a malformed registry argument", bridge({ registryArgs: { ...LINK.bridge.registryArgs, aspWindowSec: 0 } }), /aspWindowSec/],
		["no pool", { ...STACK, link: { bridge: LINK.bridge } }, /link\.pool is not an object/],
		["another deployment than the pin's", bridge({ portal: evm(70) }), /link and tee name different deployments/],
		["no L1 RPC", { ...SANDBOX, link: LINK }, /link needs an l1Rpc/],
		["a policy that is not a boolean", { ...STACK, policy: "true" }, /policy is not a boolean/],
		["a policy with no link", { ...STACK, link: null }, /policy needs a link and a tee pin/],
	])("refuses a handle with %s", (_name, handle, error) => {
		expect(() => identityOf(handle, ORIGIN)).toThrow(error)
	})
})
