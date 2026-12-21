import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { describe, expect, it } from "vitest"
import { hubInstance } from "@pp/bridge-spec/aztec"
import { tokenBridgeHubArtifact } from "./artifacts"
import { deriveHubTokenInstance } from "./hub-token"
import { assertManifestTokensDerive, manifestToken, parseManifestV2, parseManifestV2Strict } from "./manifest-v2"
import { predictPortal } from "./portal-address"

const TOKEN_CLASS_ID = "0x156875989b98626105fadf6e6b343939c7a8dd07c16036b382bd5c5a47149248"
const FACTORY = "0x3333333333333333333333333333333333333333"
const IMPL = "0x1111111111111111111111111111111111111111"
const ERC20 = "0x00000000000000000000000000000000000e2c20"
const ASP_REGISTRY = "0x0000000000000000000000000000000000000000000000000000000000000ab1"
const NAME_WORD = "0x005465737420546f6b656e000000000000000000000000000000000000000000"
const SYMBOL_WORD = "0x0054535400000000000000000000000000000000000000000000000000000000"
/** A generation with no ASP registry binds the zero address, which the schema accepts. */
const NO_REGISTRY = `0x${"0".repeat(64)}`
const hubRecord = (registry: string) => ({
	salt: `0x${"0".repeat(24)}${FACTORY.slice(2)}`,
	constructorArtifact: "constructor",
	constructorArgs: [TOKEN_CLASS_ID, FACTORY, registry],
})
/** Derived as a deploy derives it (`hubInstance`), apart from the `deriveManifestHub` that strict parsing checks against. */
const hubAt = async (registry: string) =>
	(await hubInstance(tokenBridgeHubArtifact, { tokenClassId: TOKEN_CLASS_ID, factory: FACTORY, registry })).address.toString()
const HUB = await hubAt(ASP_REGISTRY)

async function fixture(registry = ASP_REGISTRY) {
	const hub = registry === ASP_REGISTRY ? HUB : await hubAt(registry)
	const inst = await deriveHubTokenInstance(
		AztecAddress.fromStringUnsafe(hub),
		ERC20,
		{ nameWord: NAME_WORD, symbolWord: SYMBOL_WORD, decimals: 18 },
		TOKEN_CLASS_ID,
		AztecAddress.fromStringUnsafe(registry),
	)
	return {
		schema: 2,
		network: "sandbox",
		l1ChainId: 31337,
		walletChainId: 31337,
		bridge: {
			l1: {
				registry: "0x0000000000000000000000000000000000000001",
				factory: FACTORY,
				implementation: IMPL,
				guardian: "0x0000000000000000000000000000000000000002",
			},
			l2: {
				hub: { ...hubRecord(registry), address: hub },
				aspRegistry: registry,
				tokenClassId: TOKEN_CLASS_ID,
				tokenArtifactSha256: "a".repeat(64),
			},
			tokens: [
				{
					erc20: ERC20,
					portal: predictPortal(FACTORY, IMPL, ERC20),
					l2Token: inst.address.toString(),
					nameWord: NAME_WORD,
					symbolWord: SYMBOL_WORD,
					decimals: 18,
					displayName: "Test Token",
					displaySymbol: "TST",
					source: "permissionless-mint",
					sourceContract: "TestUsdc",
					maxWholePerTx: 1000,
				},
			],
		},
		privateClaimMode: "salt-v2",
	}
}

type Fixture = Awaited<ReturnType<typeof fixture>>

describe("manifest v2 (strict, self-deriving)", () => {
	it("accepts a coherent manifest and derives every token", async () => {
		const m = await parseManifestV2Strict(await fixture())
		expect(m.bridge?.tokens[0].displaySymbol).toBe("TST")
		expect(manifestToken(m, ERC20.toUpperCase())?.erc20).toBe(ERC20)
		expect(manifestToken(m, "0x0000000000000000000000000000000000000009")).toBeUndefined()
	})

	it("accepts a generation with no ASP registry and derives its hub and every token under the zero address", async () => {
		const m = await parseManifestV2Strict(await fixture(NO_REGISTRY))
		expect(m.bridge?.l2.aspRegistry).toBe(NO_REGISTRY)
		expect(m.bridge?.l2.hub.address).not.toBe(HUB)
		expect(m.bridge?.tokens[0].l2Token).not.toBe((await fixture()).bridge.tokens[0].l2Token)
	})

	it("accepts bridge: null (the placeholder network)", async () => {
		const m = parseManifestV2({ ...(await fixture()), bridge: null })
		expect(m.bridge).toBeNull()
		await expect(assertManifestTokensDerive(m)).resolves.toBeUndefined()
	})

	it("rejects a portal that is not the factory's CREATE2 for the token", async () => {
		const raw = await fixture()
		raw.bridge.tokens[0].portal = "0x00000000000000000000000000000000000000ee"
		expect(() => parseManifestV2(raw)).toThrow(/tokens\.0\.portal: portal is not the factory's CREATE2/)
	})

	it("rejects an l2Token the hub would not derive", async () => {
		const raw = await fixture()
		raw.bridge.tokens[0].l2Token = `0x${"1".repeat(64)}`
		await expect(parseManifestV2Strict(raw)).rejects.toThrow(/is not the hub's derivation/)
	})

	it("rejects a hub address that is not the instantiation of its own record, and a salt that is not the factory", async () => {
		const carried = await fixture()
		carried.bridge.l2.hub.address = `0x${"2".repeat(64)}`
		await expect(parseManifestV2Strict(carried)).rejects.toThrow(/not the instantiation of its own record/)
		const foreignSalt = await fixture()
		foreignSalt.bridge.l2.hub.salt = `0x${"3".repeat(64)}`
		expect(() => parseManifestV2(foreignSalt)).toThrow(/hub salt must be the factory/)
	})

	it("rejects hub constructor args that disagree with the manifest", async () => {
		const raw = await fixture()
		raw.bridge.l2.hub.constructorArgs = [TOKEN_CLASS_ID, "0x0000000000000000000000000000000000000009", ASP_REGISTRY]
		expect(() => parseManifestV2(raw)).toThrow(/hub constructorArgs must be \[tokenClassId, factory, aspRegistry\]/)
	})

	it("rejects hub constructor args that differ in the class id, the registry or the count, and another constructor", async () => {
		for (const args of [
			[ASP_REGISTRY, FACTORY, ASP_REGISTRY],
			[TOKEN_CLASS_ID, FACTORY, TOKEN_CLASS_ID],
			[TOKEN_CLASS_ID, FACTORY, ASP_REGISTRY, ASP_REGISTRY],
		]) {
			const raw = await fixture()
			raw.bridge.l2.hub.constructorArgs = args
			expect(() => parseManifestV2(raw), String(args.length)).toThrow(/hub constructorArgs must be/)
		}
		const init = await fixture()
		init.bridge.l2.hub.constructorArtifact = "init"
		expect(() => parseManifestV2(init)).toThrow(/the hub has one constructor/)
	})

	it("requires a source contract for a permissionless-mint token only", async () => {
		const unsourced = ({ sourceContract: _, ...t }: Fixture["bridge"]["tokens"][number]) => t
		const minted = await fixture()
		minted.bridge.tokens = [unsourced(minted.bridge.tokens[0]!)] as Fixture["bridge"]["tokens"]
		expect(() => parseManifestV2(minted)).toThrow(/required for permissionless-mint/)
		const canonical = await fixture()
		canonical.bridge.tokens = [{ ...unsourced(canonical.bridge.tokens[0]!), source: "canonical" }] as Fixture["bridge"]["tokens"]
		expect(() => parseManifestV2(canonical)).not.toThrow()
	})

	const field = (m: Fixture, key: "guardian" | "aspRegistry" | "tokenClassId" | "tokenArtifactSha256", f: (v: string) => string) => {
		if (key === "guardian") m.bridge.l1.guardian = f(m.bridge.l1.guardian)
		else m.bridge.l2[key] = f(m.bridge.l2[key])
	}
	it.each([
		["guardian", /20-byte 0x hex address/],
		["aspRegistry", /32-byte 0x hex address/],
		["tokenClassId", /32-byte 0x hex word/],
		["tokenArtifactSha256", /tokenArtifactSha256/],
	] as const)("rejects a %s with a prefix or one digit too many", async (key, message) => {
		for (const f of [(v: string) => `a${v}`, (v: string) => `${v}0`]) {
			const raw = await fixture()
			field(raw, key, f)
			expect(() => parseManifestV2(raw)).toThrow(message)
		}
	})

	it("rejects duplicate tokens and unknown keys", async () => {
		const dup = await fixture()
		dup.bridge.tokens.push({ ...dup.bridge.tokens[0], erc20: ERC20.toUpperCase().replace("0X", "0x") })
		expect(() => parseManifestV2(dup)).toThrow(/duplicate token/)

		const unknown = await fixture()
		;(unknown as { extra?: unknown }).extra = 1
		expect(() => parseManifestV2(unknown)).toThrow(/Unrecognized key/)
	})
})
