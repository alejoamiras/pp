import { bridgeKeysTypedData, deriveClaimKey } from "@pp/bridge-spec"
import { openPoolClient, PoolClientError, secretDerivationTypedData } from "@pp/pool-client"
import { type Hex, parseSignature, serializeCompactSignature, signatureToCompactSignature, toHex, zeroAddress } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { describe, expect, it, vi } from "vitest"
import {
	aztecWallet,
	bridgeSpend,
	context,
	DEPLOYMENT,
	FakeChain,
	fakePool,
	manifest,
	memoryStore,
	NETWORK,
	openSession,
	randomRecipient,
} from "../test/client-fakes"
import { BridgeClientError } from "./errors"
import { BridgeSession, checkBridgeSignature, checkPoolSignature, openBridgeSession, useSession } from "./session"
import { submit } from "./submit"

vi.mock("@pp/pool-client", async (actual) => ({ ...(await actual<typeof import("@pp/pool-client")>()), openPoolClient: vi.fn() }))

// anvil's well-known key #1, signing both sign-in payloads for the fakes' manifest.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d")
const OWNER = signer.address
const SIGNATURE = await signer.signTypedData(secretDerivationTypedData(OWNER))
const keysPayload = (chainId: number, portal = manifest().bridge!.portal) => bridgeKeysTypedData({ l1Address: OWNER, chainId, portal })
const BRIDGE_SIGNATURE = await signer.signTypedData(keysPayload(31337))
const options = () => ({
	manifest: manifest(),
	l1Address: OWNER,
	signature: SIGNATURE,
	bridgeSignature: BRIDGE_SIGNATURE,
	artifacts: {} as never,
})
/** The 65-byte form with v 0/1 and the 64-byte EIP-2098 form of `sig`. */
function otherForms(sig: Hex): Hex[] {
	const parsed = parseSignature(sig)
	return [
		`${sig.slice(0, 130)}${(Number(parsed.v) - 27).toString(16).padStart(2, "0")}` as Hex,
		serializeCompactSignature(signatureToCompactSignature(parsed)),
	]
}

describe("BridgeSession", () => {
	it("cannot be built or imitated outside openBridgeSession", async () => {
		expect(() => new BridgeSession(Symbol("BridgeSession"), {} as never)).toThrow(BridgeClientError)
		const forged = Object.create(BridgeSession.prototype)
		expect(() => useSession(forged, DEPLOYMENT.id)).toThrow(expect.objectContaining({ code: "FORGED_SESSION" }))
		const real = await openSession()
		expect(() => useSession({ ...real }, DEPLOYMENT.id)).toThrow(expect.objectContaining({ code: "FORGED_SESSION" }))
		const elsewhere = await openSession(fakePool(), manifest(toHex(0x0b6n, { size: 32 })))
		expect(() => useSession(elsewhere, DEPLOYMENT.id)).toThrow(expect.objectContaining({ code: "SESSION_DEPLOYMENT_MISMATCH" }))
	})

	it("is frozen, serialises to {}, and keeps the pool methods it bound at open", async () => {
		const pool = fakePool()
		pool.assertRecoverable.mockRejectedValue(new PoolClientError("SPEND_CHECK_FAILED", "x", { check: "nullifier" }))
		const s = await openSession(pool)
		expect(() => {
			;(s as unknown as { pool: unknown }).pool = fakePool()
		}).toThrow(TypeError)
		expect(() => {
			;(s.pool as { nullifierOf: unknown }).nullifierOf = async () => 0n
		}).toThrow(TypeError)
		expect(JSON.stringify(s)).toBe("{}")
		expect(Object.isFrozen(s)).toBe(true)

		Object.assign(pool, { nullifierOf: async () => 0n, assertRecoverable: async () => {} })
		expect(await s.pool.nullifierOf(1n)).not.toBe(0n)
		const chain = new FakeChain()
		const ctx = context(chain, memoryStore().store)
		const recipient = await randomRecipient()
		ctx.preflights.record(DEPLOYMENT.id, recipient, aztecWallet([recipient]), NETWORK)
		await expect(submit(ctx, await bridgeSpend(recipient), chain.wallet(), s)).rejects.toMatchObject({
			code: "SPEND_MISMATCH",
			check: "nullifier",
		})
		expect(chain.writeContract).not.toHaveBeenCalled()
	})

	it("rejects with a client error carrying nothing of a throwing option getter", async () => {
		const sentinel = "sentinel-7f3a"
		const a = options()
		Object.defineProperty(a, "signature", {
			get: () => {
				throw new Error(sentinel)
			},
		})
		let returned: unknown
		expect(() => {
			returned = openBridgeSession(a)
		}).not.toThrow()
		const e = await (returned as Promise<unknown>).catch((x: unknown) => x)
		expect(e).toBeInstanceOf(BridgeClientError)
		expect(JSON.stringify(e) + String(e) + String((e as Error).cause ?? "")).not.toContain(sentinel)
	})

	it("derives its keys and deployment from the options as they were when opening began, the claim key from the bridge-keys signature alone", async () => {
		vi.mocked(openPoolClient).mockClear()
		vi.mocked(openPoolClient).mockResolvedValueOnce(fakePool() as never)
		const a = options()
		const pending = openBridgeSession(a)
		a.signature = `0x${"33".repeat(65)}`
		a.bridgeSignature = `0x${"44".repeat(65)}`
		a.manifest.bridge = { ...a.manifest.bridge!, hub: toHex(0x0b6n, { size: 32 }) }
		const { secrets } = useSession(await pending, DEPLOYMENT.id)
		expect(secrets.claimKey).toEqual(deriveClaimKey(BRIDGE_SIGNATURE, OWNER))
		expect(secrets.claimKey).not.toEqual(deriveClaimKey(SIGNATURE, OWNER))
		expect(vi.mocked(openPoolClient).mock.calls[0]?.[0]).toMatchObject({ signature: SIGNATURE })
	})

	it("refuses either signature unless it is the owner's over its own payload, before the pool client opens, in any of its three forms", async () => {
		vi.mocked(openPoolClient).mockClear()
		const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a")
		const refusals: [Partial<ReturnType<typeof options>>, string][] = [
			[{ signature: await other.signTypedData(secretDerivationTypedData(OWNER)) }, "POOL_SIGNATURE_INVALID"],
			[{ signature: BRIDGE_SIGNATURE }, "POOL_SIGNATURE_INVALID"],
			[{ bridgeSignature: await other.signTypedData(keysPayload(31337)) }, "BRIDGE_SIGNATURE_INVALID"],
			[{ bridgeSignature: await signer.signTypedData(keysPayload(11155111)) }, "BRIDGE_SIGNATURE_INVALID"],
			[
				{ bridgeSignature: await signer.signTypedData(keysPayload(31337, "0x00000000000000000000000000000000000000a1")) },
				"BRIDGE_SIGNATURE_INVALID",
			],
			[{ bridgeSignature: SIGNATURE }, "BRIDGE_SIGNATURE_INVALID"],
			[{ bridgeSignature: `0x${"11".repeat(64)}` }, "BRIDGE_SIGNATURE_INVALID"],
		]
		for (const [edit, code] of refusals)
			await expect(openBridgeSession({ ...options(), ...edit }), code).rejects.toMatchObject({ code })
		expect(openPoolClient).not.toHaveBeenCalled()
		// Each check alone: an address no key controls is refused under the check's own code.
		await expect(checkPoolSignature(zeroAddress, SIGNATURE)).rejects.toMatchObject({ code: "POOL_SIGNATURE_INVALID" })
		await expect(checkBridgeSignature(options().manifest, zeroAddress, BRIDGE_SIGNATURE)).rejects.toMatchObject({
			code: "BRIDGE_SIGNATURE_INVALID",
		})
		const [pool, bridge] = [otherForms(SIGNATURE), otherForms(BRIDGE_SIGNATURE)]
		for (const i of [0, 1]) {
			vi.mocked(openPoolClient).mockResolvedValueOnce(fakePool() as never)
			const s = await openBridgeSession({ ...options(), signature: pool[i] as Hex, bridgeSignature: bridge[i] as Hex })
			expect(useSession(s, DEPLOYMENT.id).secrets.claimKey).toEqual(deriveClaimKey(BRIDGE_SIGNATURE, OWNER))
		}
	})

	it("refuses a manifest without a bridge before opening the pool client, and hands the pool client a given prover, else no prover key", async () => {
		vi.mocked(openPoolClient).mockClear()
		const a = options()
		await expect(openBridgeSession({ ...a, manifest: { ...a.manifest, bridge: undefined } })).rejects.toBeInstanceOf(BridgeClientError)
		expect(openPoolClient).not.toHaveBeenCalled()
		const prover = { fullProve: vi.fn() } as never
		vi.mocked(openPoolClient).mockResolvedValueOnce(fakePool() as never)
		await openBridgeSession({ ...a, prover })
		expect(vi.mocked(openPoolClient).mock.calls[0]?.[0]).toMatchObject({ prover })
		vi.mocked(openPoolClient).mockResolvedValueOnce(fakePool() as never)
		await openBridgeSession(a)
		expect(Object.keys(vi.mocked(openPoolClient).mock.calls[1]?.[0] ?? { missing: 1 })).not.toContain("prover")
	})
})
