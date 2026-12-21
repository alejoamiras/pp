import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { FunctionCall } from "@aztec-labs/stdlib/abi"
import { type LinkCore, linkHashV1 } from "@pp/bridge-spec/aztec"
import { describe, expect, it } from "vitest"
import { DiscoveryPinError, discoveryPinArgs, discoveryPinFor, discoveryPinOf, pinDiscovery } from "./discovery-pin"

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

/** A wallet whose PXE holds `stored` as the token's pin once anything was written, or whose write fails with `refusal`. */
function wallet(stored?: Fr[], refusal?: string) {
	const calls: { call: FunctionCall; scopes: AztecAddress[] }[] = []
	let written: Fr[] | undefined
	return {
		calls,
		executeUtility: async (call: FunctionCall, opts: { scopes: AztecAddress[] }) => {
			calls.push({ call, scopes: opts.scopes })
			if (call.name === "store_discovery_pin" && refusal !== undefined) throw new Error(`Assertion failed: ${refusal}`)
			if (call.name === "store_discovery_pin") written = stored ?? [Fr.ONE, ...call.args]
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

	// A utility call syncs the token for each scope first, and a sync before the pin stores outputs unchecked.
	it("writes the pin and reads it back with no scopes, so neither call syncs the token", async () => {
		const w = wallet()
		await pinDiscovery(w as never, token(), LINK)
		const [write, read] = w.calls
		const [registry, recipient, halves] = discoveryPinArgs(LINK)
		expect(write?.call.name).toBe("store_discovery_pin")
		expect(write?.call.args).toEqual([registry.toField(), recipient.toField(), ...halves])
		expect(read?.call.name).toBe("discovery_pin")
		for (const c of w.calls) expect(c.scopes).toEqual([])
	})

	it("names a pin read back that is not the link's", async () => {
		const [registry, recipient, [hi, lo]] = discoveryPinArgs(LINK)
		const w = wallet([Fr.ONE, registry.toField(), recipient.toField(), hi, lo.add(Fr.ONE)])
		await expect(pinDiscovery(w as never, token(), LINK)).rejects.toEqual(new DiscoveryPinError("PIN_NOT_READ_BACK"))
	})

	// Fails if a reader of the pin cannot tell no pin from the link's, or reads an answer of another shape as a pin.
	it("reads no pin as none and a written pin as its link's, with no scopes", async () => {
		const w = wallet()
		expect(await discoveryPinOf(w as never, token())).toBeNull()
		await pinDiscovery(w as never, token(), LINK)
		expect(await discoveryPinOf(w as never, token())).toEqual(discoveryPinFor(LINK))
		const odd = wallet([new Fr(2n), Fr.ZERO, Fr.ZERO, Fr.ZERO, Fr.ZERO])
		await odd.executeUtility({ name: "store_discovery_pin", args: [] } as never, { scopes: [] })
		await expect(discoveryPinOf(odd as never, token())).rejects.toEqual(new DiscoveryPinError("PIN_NOT_READ_BACK"))
		for (const c of [...w.calls, ...odd.calls]) expect(c.scopes).toEqual([])
	})

	it("names the token's refusals, and passes any other failure through", async () => {
		const run = (refusal: string) => pinDiscovery(wallet(undefined, refusal) as never, token(), LINK)
		await expect(run("token synced before discovery pin")).rejects.toEqual(new DiscoveryPinError("SYNCED_BEFORE_PIN"))
		await expect(run("discovery pin differs")).rejects.toEqual(new DiscoveryPinError("PIN_DIFFERS"))
		await expect(run("node unreachable")).rejects.toThrow("Assertion failed: node unreachable")
	})
})
