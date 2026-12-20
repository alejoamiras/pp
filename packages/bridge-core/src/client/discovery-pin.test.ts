import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { FunctionCall } from "@aztec-labs/stdlib/abi"
import { type LinkCore, linkHashV1 } from "@pp/bridge-spec/aztec"
import { describe, expect, it } from "vitest"
import { discoveryPinArgs, MAX_PIN_OWNERS, pinDiscovery } from "./discovery-pin"

const LINK: LinkCore = {
	chainId: 31337n,
	rollupVersion: 7n,
	teeRegistry: "0x00000000000000000000000000000000000071ee",
	teeL2Recipient: `0x${"00".repeat(31)}4b`,
	hub: `0x${"00".repeat(31)}48`,
	token: `0x${"00".repeat(31)}70`,
	portal: "0x0000000000000000000000000000000000000b07",
}
const token = () => AztecAddress.fromBigIntUnsafe(0x70n)

/** A wallet whose PXE holds `stored` as the token's pin once anything was written. */
function wallet(accounts: number, stored?: Fr[]) {
	const calls: { call: FunctionCall; scopes: AztecAddress[] }[] = []
	const items = Array.from({ length: accounts }, (_, i) => AztecAddress.fromBigIntUnsafe(BigInt(0x100 + i)))
	let written: Fr[] | undefined
	return {
		calls,
		items,
		getAccounts: async () => items.map((item) => ({ item, alias: "" })),
		executeUtility: async (call: FunctionCall, opts: { scopes: AztecAddress[] }) => {
			calls.push({ call, scopes: opts.scopes })
			if (call.name === "store_discovery_pin") written = stored ?? [Fr.ONE, ...call.args.slice(0, 4)]
			return { result: call.name === "discovery_pin" ? (written ?? [Fr.ZERO, Fr.ZERO, Fr.ZERO, Fr.ZERO, Fr.ZERO]) : [] }
		},
	}
}

describe("pinDiscovery", () => {
	it("pins the link's registry, recipient and link hash halves", () => {
		const [registry, recipient, [hi, lo]] = discoveryPinArgs(LINK)
		expect(registry.toString()).toBe(LINK.teeRegistry)
		expect(recipient.toString()).toBe(LINK.teeL2Recipient)
		expect(`0x${hi.toBigInt().toString(16).padStart(32, "0")}${lo.toBigInt().toString(16).padStart(32, "0")}`).toBe(linkHashV1(LINK))
	})

	it("writes the pin with every account as an owner the token checks and a scope the PXE syncs, then reads it back", async () => {
		const w = wallet(3)
		await pinDiscovery(w as never, token(), LINK)
		const [write, read] = w.calls
		const [registry, recipient, halves] = discoveryPinArgs(LINK)
		expect(write?.call.name).toBe("store_discovery_pin")
		expect(write?.call.args).toEqual([
			registry.toField(),
			recipient.toField(),
			...halves,
			...w.items.map((a) => a.toField()),
			...Array(MAX_PIN_OWNERS - 3).fill(Fr.ZERO),
			new Fr(3),
		])
		expect(read?.call.name).toBe("discovery_pin")
		for (const c of w.calls) expect(c.scopes).toEqual(w.items)
	})

	it("refuses a pin read back that is not the link's", async () => {
		const [registry, recipient, [hi, lo]] = discoveryPinArgs(LINK)
		const w = wallet(1, [Fr.ONE, registry.toField(), recipient.toField(), hi, lo.add(Fr.ONE)])
		await expect(pinDiscovery(w as never, token(), LINK)).rejects.toThrow("reset this wallet's data for the token")
	})

	it("refuses a wallet with more accounts than one write checks, before writing", async () => {
		const w = wallet(MAX_PIN_OWNERS + 1)
		await expect(pinDiscovery(w as never, token(), LINK)).rejects.toThrow(`1 to ${MAX_PIN_OWNERS} accounts`)
		expect(w.calls).toHaveLength(0)
	})
})
