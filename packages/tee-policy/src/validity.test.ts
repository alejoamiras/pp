import { readFileSync } from "node:fs"
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { type ContractArtifact, encodeArguments, FunctionSelector, getAllFunctionAbis, loadContractArtifact } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { BlockHeader } from "@aztec-labs/stdlib/tx"
import { toWord, utf8 } from "@pp/bridge-spec/aztec/register-hash"
import { describe, expect, it } from "vitest"
import {
	ASP_TRUST,
	type ClaimsChange,
	claimsWorld,
	type Deposit,
	expectedBody,
	METADATA,
	preimageAddress,
	registryArgs,
	withEveryPart,
} from "../fixtures/claims-world"
import { largestSettleRequest, SYNTHETIC_CORE, settleWorld } from "../fixtures/synthetic"
import { slotOf } from "../fixtures/wire"
import { TxEffectsAtAnchorHintsSchema } from "./hints"
import { ASP_REGISTRY_CONSTRUCTOR, checkLink, HUB_CONSTRUCTOR, TOKEN_CONSTRUCTOR } from "./link"
import type { InstancePreimage, ValidityRequestV1 } from "./policy-signer"
import { CLAIM_REFUSALS, KIND_REFUSALS, LINK_REFUSALS, ValidityRefusedError } from "./refusals"
import { BlockHeaderSchema, MAX_WIRE_STRING } from "./bounds"
import { CompleteAddressSchema, SettleRequestV2Schema, SpentNoteSchema, ValidityRequestV1Schema } from "./requests"
import { PRIVATE_BALANCES_SLOT } from "./notes"
import { checkValidity } from "./validity"

type Hex = `0x${string}`

const refusal = (req: ValidityRequestV1): Promise<string | undefined> =>
	checkValidity(req).then(
		() => undefined,
		(e) => (e instanceof ValidityRefusedError ? e.code : `threw ${e}`),
	)

const artifact = (path: string): ContractArtifact =>
	loadContractArtifact(JSON.parse(readFileSync(new URL(`../../../contracts/bridge/aztec/${path}`, import.meta.url), "utf8")))

const CLASSES = {
	hub: artifact("token_bridge_hub/target/token_bridge_hub_contract-TokenBridgeHub.json"),
	token: artifact("labelled_token/target/labelled_token-LabelledToken.json"),
	registry: artifact("asp_registry/target/asp_registry-AspRootRegistry.json"),
}
const world = (deposits?: Deposit[] | number, change?: ClaimsChange) => claimsWorld(CLASSES, deposits, change)

const constructorOf = (artifact: ContractArtifact) => getAllFunctionAbis(artifact).find((f) => f.name === "constructor")!
const constructorSelector = async (artifact: ContractArtifact) => {
	const c = constructorOf(artifact)
	return (await FunctionSelector.fromNameAndParameters(c.name, c.parameters)).toString()
}

/** `r` with a hub preimage changed by `change`, and `core.hub` moved to wherever the changed preimage derives. */
async function rehomed(r: ValidityRequestV1, change: Partial<InstancePreimage>): Promise<ValidityRequestV1> {
	const p = { ...r.proof.hubPreimage, ...change }
	const hub = await preimageAddress(HUB_CONSTRUCTOR, p)
	return { ...r, core: { ...r.core, hub: hub.toString() as Hex }, proof: { ...r.proof, hubPreimage: p } }
}

/** `r` with a registry preimage changed by `change`; the hub still names the registry it named. */
const registryWith = (r: ValidityRequestV1, change: Partial<InstancePreimage>): ValidityRequestV1 => ({
	...r,
	proof: { ...r.proof, aspRegistryPreimage: { ...r.proof.aspRegistryPreimage, ...change } },
})

/** `r` under a registry deployed with the ASP key `signer` and window `window`, and its hub rehomed to name it. */
async function underRegistry(r: ValidityRequestV1, signer: bigint, window: bigint): Promise<ValidityRequestV1> {
	const preimage = { ...r.proof.aspRegistryPreimage, constructorArgs: registryArgs(new Fr(signer), new Fr(window)) }
	const [tokenClass, factory, , teeRegistry, teeL2Recipient] = r.proof.hubPreimage.constructorArgs as [Fr, Fr, Fr, Fr, Fr]
	const registry = await preimageAddress(ASP_REGISTRY_CONSTRUCTOR, preimage)
	const moved = await rehomed(r, { constructorArgs: [tokenClass, factory, registry.toField(), teeRegistry, teeL2Recipient] })
	return registryWith(moved, preimage)
}

/** An address no Grumpkin point has for its x. */
async function pointless(): Promise<AztecAddress> {
	for (let x = 1n; ; x++) {
		const a = AztecAddress.fromBigIntUnsafe(x)
		if (!(await a.isValid())) return a
	}
}

/** `req` as the wallet sends it, changed at each path, and parsed as the enclave parses it: a parse that throws refuses. */
function onTheWire(req: ValidityRequestV1, changes: readonly (readonly [readonly (string | number)[], unknown])[] = []) {
	const wire = JSON.parse(jsonStringify(req))
	for (const [path, value] of changes) slotOf(wire, [...path]).set(value)
	return ValidityRequestV1Schema.safeParseAsync(wire).catch(() => ({ success: false as const, data: undefined }))
}

const word = (n: bigint) => n.toString(16).padStart(64, "0")

/** `wire` with every field-width hex string in upper case. */
function fieldsInUpperCase(wire: unknown): unknown {
	if (typeof wire === "string") return /^0x[0-9a-f]{64}$/.test(wire) ? `0x${wire.slice(2).toUpperCase()}` : wire
	if (Array.isArray(wire)) return wire.map(fieldsInUpperCase)
	if (wire === null || typeof wire !== "object") return wire
	return Object.fromEntries(Object.entries(wire).map(([k, v]) => [k, fieldsInUpperCase(v)]))
}

// The policy signs screened only for a token class whose emit_validity expires a screened transaction SPEND_WINDOW
// after its S1's anchor, the window every later spend of its outputs is held to (provenance's landedInWindow).
// SCREENED_TOKEN_CLASSES lists those classes, pinned to the compiled token; this synthetic deployment's class is none.
describe("checkValidity, screened", () => {
	it("refuses a screened request from a token class that is not listed, once its parts fit the kind", async () => {
		const w = await world(2)
		const every = await withEveryPart(w)
		const shapes: ValidityRequestV1[] = [
			{ ...every, kind: "screened" },
			{ ...every, kind: "screened", claims: [], exits: [] },
			{ ...every, kind: "screened", claims: [], exits: [], asp: undefined },
			{ ...w.request, kind: "screened" },
		]
		expect(await Promise.all(shapes.map(refusal))).toEqual(["S1_KIND_PARTS", "S1_SCREENED_CLASS", "S1_KIND_PARTS", "S1_KIND_PARTS"])
	})
})

describe("checkValidity, claims", () => {
	it("signs a batch of claims: each message's siloed nullifier and each mint's siloed note hash, as the client derives them", async () => {
		const w = await world(3)
		const body = await checkValidity(w.request)
		expect(body).toEqual(await expectedBody(w))
	})

	it("derives the hub, token and registry as the compiled classes do, and lists notes in their balance slot", async () => {
		expect(HUB_CONSTRUCTOR.toString()).toBe(await constructorSelector(CLASSES.hub))
		expect(TOKEN_CONSTRUCTOR.toString()).toBe(await constructorSelector(CLASSES.token))
		expect(ASP_REGISTRY_CONSTRUCTOR.toString()).toBe(await constructorSelector(CLASSES.registry))
		const args = registryArgs(Fr.fromHexString(ASP_TRUST.signer), new Fr(ASP_TRUST.windowSec))
		const roles = args.slice(0, 2).map((f) => AztecAddress.fromFieldUnsafe(f))
		const encoded = encodeArguments(constructorOf(CLASSES.registry), [...roles, EthAddress.fromString(ASP_TRUST.signer), 900])
		expect(encoded, "the registry's key and window encode as one field each").toEqual(args)
		const slot = (CLASSES.token as unknown as { storageLayout: Record<string, { slot: Fr }> }).storageLayout.private_balances!.slot
		expect(slot.toBigInt()).toBe(PRIVATE_BALANCES_SLOT)
	})

	it("refuses every request that does not fit its kind or its deployment, with the first check's code", async () => {
		const w = await world(2)
		const r = w.request
		const other = await AztecAddress.random()
		const [c0, c1] = r.claims as [ValidityRequestV1["claims"][0], ValidityRequestV1["claims"][0]]
		const [o0, o1] = r.outputs as [ValidityRequestV1["outputs"][0], ValidityRequestV1["outputs"][0]]
		const sentElsewhere = await world(w.deposits, {
			sentFrom: { portal: "0x00000000000000000000000000000000000b0b0b", chainId: 31337n },
		})
		const registeredElsewhere = await world(w.deposits, { registeredPortal: "0x00000000000000000000000000000000000b0b0b" })
		const zeroLabel = await world([{ ...w.deposits[0]!, label: 0n }])
		const twin = await world([w.deposits[0]!, { ...w.deposits[0]!, nullifier: w.deposits[0]!.nullifier + 1n }])
		const [spend] = (await withEveryPart(w)).spends
		const wide = { ...METADATA, nameWord: `0x01${METADATA.nameWord.slice(4)}` as Hex }
		const widelyRegistered = await world(w.deposits, { registeredMetadata: wide })
		const [factory, preimage] = [w.hubArgs[1]!, r.proof.hubPreimage]
		const otherWord = toWord(utf8("Other"))
		const exit = {
			kind: "screened" as const,
			payee: "0x00000000000000000000000000000000000000ee" as Hex,
			parts: [{ label: c0.label, amount: 1n }],
		}
		/** The hub's arguments with its TEE registry and recipient each XORed with the given bit. */
		const withTee = (registryBit: bigint, recipientBit: bigint) => [
			...w.hubArgs.slice(0, 3),
			new Fr(w.hubArgs[3]!.toBigInt() ^ registryBit),
			new Fr(w.hubArgs[4]!.toBigInt() ^ recipientBit),
		]
		const hubWith = (change: Partial<InstancePreimage>): ValidityRequestV1 => ({
			...r,
			proof: { ...r.proof, hubPreimage: { ...preimage, ...change } },
		})
		const spendBeside = { ...r, spends: [spend!] }
		expect((await onTheWire(spendBeside)).success, "the spend row parses").toBe(true)
		const cases: [string, ValidityRequestV1, string][] = [
			["a ragequit of claims", { ...r, kind: "ragequit" }, "S1_KIND_PARTS"],
			["a screened request", { ...r, kind: "screened" }, "S1_KIND_PARTS"],
			["a kind the parts table inherits", { ...r, kind: "toString" as ValidityRequestV1["kind"] }, "S1_KIND_PARTS"],
			["no claim", { ...r, claims: [], outputs: [] }, "S1_KIND_PARTS"],
			["a spend beside the claims", spendBeside, "S1_KIND_PARTS"],
			["an exit beside the claims", { ...r, exits: [exit] }, "S1_KIND_PARTS"],
			["an ASP part beside the claims", { ...r, asp: { liveness: undefined as never, members: [] } }, "S1_KIND_PARTS"],
			["a rollup version no actor names", { ...r, core: { ...r.core, rollupVersion: 2n ** 53n } }, "S1_LINK_MALFORMED"],
			[
				"a hub preimage under another salt",
				{ ...r, proof: { ...r.proof, hubPreimage: { ...r.proof.hubPreimage, salt: new Fr(7n) } } },
				"S1_LINK_HUB",
			],
			[
				"a factory word past an L1 address, under the hub it derives",
				await rehomed(r, { constructorArgs: [w.hubArgs[0]!, new Fr(factory.toBigInt() + (1n << 160n)), ...w.hubArgs.slice(2)] }),
				"S1_LINK_HUB",
			],
			// Each under the hub its preimage derives, so only the pair the hub holds differs from the core's.
			["a hub holding another TEE registry", await rehomed(r, { constructorArgs: withTee(1n, 0n) }), "S1_LINK_HUB"],
			["a hub holding another TEE recipient", await rehomed(r, { constructorArgs: withTee(0n, 1n) }), "S1_LINK_HUB"],
			[
				"a hub holding no TEE pair",
				await rehomed(r, { constructorArgs: [...w.hubArgs.slice(0, 3), Fr.ZERO, Fr.ZERO] }),
				"S1_LINK_HUB",
			],
			["a hub preimage by another deployer", hubWith({ deployer: other }), "S1_LINK_HUB"],
			["a hub preimage of another class", hubWith({ contractClassId: new Fr(0xc1a55n) }), "S1_LINK_HUB"],
			["a hub preimage under other keys", hubWith({ publicKeys: await PublicKeys.random() }), "S1_LINK_HUB"],
			["a hub for another token class", hubWith({ constructorArgs: [new Fr(1n), ...w.hubArgs.slice(1)] }), "S1_LINK_HUB"],
			[
				"a hub for another registry",
				hubWith({ constructorArgs: [w.hubArgs[0]!, factory, new Fr(1n), ...w.hubArgs.slice(3)] }),
				"S1_LINK_HUB",
			],
			["a registry preimage under another salt", registryWith(r, { salt: new Fr(7n) }), "S1_LINK_REGISTRY"],
			["another chain", { ...r, core: { ...r.core, chainId: 1n } }, "S1_LINK_REGISTER"],
			["another rollup", { ...r, core: { ...r.core, rollupVersion: 2n } }, "S1_LINK_REGISTER"],
			["a chain no actor names", { ...r, core: { ...r.core, chainId: 2n ** 53n } }, "S1_LINK_MALFORMED"],
			[
				"a portal the factory did not register",
				{ ...r, core: { ...r.core, portal: "0x00000000000000000000000000000000000b0b0b" } },
				"S1_LINK_REGISTER",
			],
			["a registration naming another portal", registeredElsewhere.request, "S1_LINK_REGISTER"],
			["other metadata", { ...r, proof: { ...r.proof, metadata: { ...r.proof.metadata, decimals: 18 } } }, "S1_LINK_REGISTER"],
			["another ERC-20", { ...r, proof: { ...r.proof, erc20: "0x00000000000000000000000000000000000e2000" } }, "S1_LINK_REGISTER"],
			["another name", { ...r, proof: { ...r.proof, metadata: { ...METADATA, nameWord: otherWord } } }, "S1_LINK_REGISTER"],
			["another symbol", { ...r, proof: { ...r.proof, metadata: { ...METADATA, symbolWord: otherWord } } }, "S1_LINK_REGISTER"],
			["a registered word wider than the factory writes", widelyRegistered.request, "S1_LINK_REGISTER"],
			["the registration at another leaf", { ...r, proof: { ...r.proof, register: c0.message } }, "S1_LINK_REGISTER"],
			["a token the hub does not derive", { ...r, core: { ...r.core, token: other.toString() as Hex } }, "S1_LINK_TOKEN"],
			["a claim to no address", { ...r, claims: [c0, { ...c1, recipient: await pointless() }] }, "S1_CLAIM_RECIPIENT"],
			["a claim by another recipient", { ...r, claims: [{ ...c0, recipient: other }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim under another label", { ...r, claims: [c0, { ...c1, label: new Fr(c1.label.toBigInt() + 1n) }] }, "S1_CLAIM_MESSAGE"],
			["a claim of another amount", { ...r, claims: [{ ...c0, amount: c0.amount + 1n }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim past a u128", { ...r, claims: [{ ...c0, amount: 2n ** 128n }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim under another salt", { ...r, claims: [{ ...c0, salt: new Fr(c0.salt.toBigInt() + 1n) }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim of another nullifier", { ...r, claims: [{ ...c0, nullifier: new Fr(1n) }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim of another change", { ...r, claims: [c0, { ...c1, changePrecommitment: new Fr(1n) }] }, "S1_CLAIM_MESSAGE"],
			["a claim of no amount", { ...r, claims: [{ ...c0, amount: 0n }, c1] }, "S1_CLAIM_MESSAGE"],
			["a claim at another claim's leaf", { ...r, claims: [{ ...c0, message: c1.message }, c1] }, "S1_CLAIM_MESSAGE"],
			["messages from another portal", sentElsewhere.request, "S1_CLAIM_MESSAGE"],
			["a mint to another owner", { ...r, outputs: [{ ...o0, owner: other }, o1] }, "S1_CLAIM_OUTPUT"],
			["a mint under another label", { ...r, outputs: [o0, { ...o1, label: c0.label }] }, "S1_CLAIM_OUTPUT"],
			["a mint of another amount", { ...r, outputs: [{ ...o0, value: o0.value - 1n }, o1] }, "S1_CLAIM_OUTPUT"],
			["mints out of order", { ...r, outputs: [o1, o0] }, "S1_CLAIM_OUTPUT"],
			["a missing mint", { ...r, outputs: [o0] }, "S1_CLAIM_OUTPUT"],
			["an extra note", { ...r, outputs: [o0, o1, o1] }, "S1_CLAIM_OUTPUT"],
			["one claim twice", { ...r, claims: [c0, c0], outputs: [o0, { ...o0, randomness: new Fr(9n) }] }, "S1_NULLIFIER_REPEATED"],
			[
				"two mints with one note hash",
				{ ...twin.request, outputs: [twin.request.outputs[0]!, twin.request.outputs[0]!] },
				"S1_OUTPUT_REPEATED",
			],
			["a claim of label 0", zeroLabel.request, "S1_LABEL_RANGE"],
		]
		for (const [name, req, code] of cases) expect(await refusal(req), name).toBe(code)
		const named = new Set(cases.map(([, , code]) => code))
		for (const code of [...KIND_REFUSALS, ...LINK_REFUSALS, ...CLAIM_REFUSALS]) expect(named, `a case for ${code}`).toContain(code)
	})

	it("binds the registry the hub names, and reads its ASP key and window from that registry's preimage", async () => {
		const r = (await world(1)).request
		const link = await checkLink(r.core, r.proof, r.anchor)
		expect(link.aspTrust).toEqual(ASP_TRUST)
		expect(link.registry.toField()).toEqual(r.proof.hubPreimage.constructorArgs[2])
		const [signer, window] = [BigInt(ASP_TRUST.signer), ASP_TRUST.windowSec]
		const under = (args: [bigint, bigint]) => registryWith(r, { constructorArgs: registryArgs(new Fr(args[0]), new Fr(args[1])) })
		const args = r.proof.aspRegistryPreimage.constructorArgs
		const at = (i: number) => registryWith(r, { constructorArgs: args.map((a, j) => (j === i ? a.add(Fr.ONE) : a)) })
		const cases: [string, ValidityRequestV1, string][] = [
			["a registry preimage under another admin", at(0), "S1_LINK_REGISTRY"],
			["a registry preimage under another poster", at(1), "S1_LINK_REGISTRY"],
			["a registry preimage under another ASP key", under([signer + 1n, window]), "S1_LINK_REGISTRY"],
			["a registry preimage under another window", under([signer, window + 1n]), "S1_LINK_REGISTRY"],
			[
				"a registry preimage by another deployer",
				registryWith(r, { deployer: AztecAddress.fromFieldUnsafe(new Fr(7n)) }),
				"S1_LINK_REGISTRY",
			],
			["a registry the hub names, with no ASP key", await underRegistry(r, 0n, window), "S1_LINK_REGISTRY"],
			[
				"a registry the hub names, its key past an L1 address",
				await underRegistry(r, signer + (1n << 160n), window),
				"S1_LINK_REGISTRY",
			],
			["a registry the hub names, with no window", await underRegistry(r, signer, 0n), "S1_LINK_REGISTRY"],
			["a registry the hub names, its window past a u32", await underRegistry(r, signer, 1n << 32n), "S1_LINK_REGISTRY"],
			// The widest key and window pass: the hub has moved, so the factory's registration no longer names it.
			["the widest key and window", await underRegistry(r, (1n << 160n) - 1n, (1n << 32n) - 1n), "S1_LINK_REGISTER"],
		]
		for (const [name, req, code] of cases) expect(await refusal(req), name).toBe(code)
	})

	it("signs what the wallet sent, in whatever case its L1 addresses arrive, and parses no word its hashes cannot take", async () => {
		const w = await world(2)
		const body = await checkValidity(w.request)
		for (const changes of [[], [[["core", "portal"], "0xb0b0000000000000000000000000000000000b0B"]]] as const) {
			const parsed = await onTheWire(w.request, changes)
			expect(parsed.success).toBe(true)
			expect(await checkValidity(parsed.data!)).toEqual(body)
		}
		const leafPastTree = Buffer.from(JSON.parse(jsonStringify(w.request)).claims[0].message, "base64")
		leafPastTree.write(word(2n ** BigInt(L1_TO_L2_MSG_TREE_HEIGHT)), 0, "hex")
		const everyPart = await withEveryPart(w)
		expect((await onTheWire(everyPart)).success).toBe(true)
		const owner = everyPart.spends[0]!.owner
		const atInfinity = "00".repeat(64)
		const ownerAtInfinity = owner.toString().replace(owner.publicKeys.ivpkM.toBuffer().toString("hex"), atInfinity)
		const spend = ["spends", 0] as const
		const registryArgs = ["proof", "aspRegistryPreimage", "constructorArgs"]
		const wireArgs: string[] = JSON.parse(jsonStringify(w.request)).proof.aspRegistryPreimage.constructorArgs
		const unparsed: [string, ValidityRequestV1, (string | number)[], unknown][] = [
			["a registry preimage of the hub's three arguments", w.request, registryArgs, wireArgs.slice(0, 3)],
			[
				"a registry preimage of the earlier class's five arguments, an intake between the poster and the key",
				w.request,
				registryArgs,
				[...wireArgs.slice(0, 2), wireArgs[0], ...wireArgs.slice(2)],
			],
			["a registry's ASP key at the field's modulus", w.request, [...registryArgs, 2], `0x${word(Fr.MODULUS)}`],
			["a leaf past its tree", w.request, ["claims", 0, "message"], leafPastTree.toString("base64")],
			["a timestamp past a u64", w.request, ["anchor", "globalVariables", "timestamp"], String(2n ** 64n)],
			["a viewing key off the curve", w.request, ["proof", "hubPreimage", "publicKeys", "ivpkM"], `0x${word(1n)}${word(1n)}`],
			["a viewing key at infinity", w.request, ["proof", "hubPreimage", "publicKeys", "ivpkM"], `0x${atInfinity}`],
			["a spend owner's viewing key at infinity", everyPart, [...spend, "owner"], ownerAtInfinity],
			["a timestamp in more digits than a u64 has", w.request, ["anchor", "globalVariables", "timestamp"], `${"0".repeat(100_000)}1`],
			[
				"a spend's tx leaf in more digits than its tree has",
				everyPart,
				[...spend, "creation", "tx", "txEffectsHints", "leafIndex"],
				"9".repeat(100_000),
			],
			[
				"a spend's transaction block before time",
				everyPart,
				[...spend, "creation", "tx", "txEffectsHints", "txBlockHeader", "globalVariables", "timestamp"],
				"-1",
			],
		]
		for (const [name, req, path, value] of unparsed) expect((await onTheWire(req, [[path, value]])).success, name).toBe(false)
	})

	it("refuses a request any of whose spends lacks its S1's anchor, at that spend", async () => {
		const wire = JSON.parse(jsonStringify(await withEveryPart(await world(1))))
		wire.spends[1].creation.s1Anchor = undefined
		const parsed = await ValidityRequestV1Schema.safeParseAsync(wire)
		expect(parsed.error?.issues.map((i) => i.path.join("."))).toEqual(["spends.1.creation.s1Anchor"])
	})

	it("walks header keys nested deep, or long and many, in linear time, holding their strings to a field's hex", async () => {
		const header = () => JSON.parse(jsonStringify(BlockHeader.random()))
		const deep = (leaf: unknown) => {
			let node: unknown = { leaf }
			for (let i = 0; i < 20_000; i++) node = { x: node }
			return { ...header(), extra: node }
		}
		const long = (leaf: unknown) => {
			let node: unknown = [...Array.from({ length: 28_000 }, () => 1), leaf]
			for (let i = 0; i < 28; i++) node = { [String(i).padStart(MAX_WIRE_STRING, "k")]: node }
			return { ...header(), extra: node }
		}
		const started = performance.now()
		const fields = await Promise.all(
			[deep, long].map(async (at) => (await BlockHeaderSchema.safeParseAsync(at(`0x${word(1n)}`))).success),
		)
		// A walk that copied the path at every node took 4 s on the deep header; a linear one takes milliseconds.
		expect(performance.now() - started).toBeLessThan(1000)
		const decimals = await Promise.all([deep, long].map(async (at) => (await BlockHeaderSchema.safeParseAsync(at("1"))).success))
		expect([fields, decimals]).toEqual([
			[true, true],
			[false, false],
		])
	})

	it("parses every header the SDK writes, hashed or not and its fields in either case, to the same header", async () => {
		const written = await Promise.all(
			Array.from({ length: 4 }, async (_, i) => {
				const h = BlockHeader.random()
				if (i % 2 === 1) await h.hash()
				return { h, wire: JSON.parse(jsonStringify(h)) }
			}),
		)
		expect(written.some(({ wire }) => "_cachedHash" in wire)).toBe(true)
		const bytes = (h: BlockHeader) => h.toBuffer().toString("hex")
		const parsed = await Promise.all(
			written.flatMap(({ wire }) => [wire, fieldsInUpperCase(wire)]).map(async (w) => bytes(await BlockHeaderSchema.parseAsync(w))),
		)
		expect(parsed).toEqual(written.flatMap(({ h }) => [bytes(h), bytes(h)]))
	})

	it("parses each word in its one spelling, and no request holding a string longer than any field's", async () => {
		const req = await withEveryPart(await world(1))
		const { request: settle } = await settleWorld(SYNTHETIC_CORE)
		const tx = ["spends", 0, "creation", "tx", "txEffectsHints"] as const
		const overLong = "x".repeat(MAX_WIRE_STRING + 1)
		// Every row parsed before the field, width and length bounds: the SDK reads a short decimal or an address's hex as a
		// field, a number as a slot, a leaf count in leading zeros as its value, and drops a key no schema names.
		const rows: [string, (string | number)[], unknown][] = [
			["a header field in decimal", ["anchor", "lastArchive", "root"], "1"],
			[
				"a header leaf count in leading zeros",
				["anchor", "state", "partial", "noteHashTree", "nextAvailableLeafIndex"],
				"00000000000000000005",
			],
			["a header field in an address's width", ["anchor", "lastArchive", "root"], `0x${"1".repeat(40)}`],
			["a slot number in an address's width", ["anchor", "globalVariables", "slotNumber"], `0x${"0".repeat(39)}5`],
			["a slot number as a JSON number", ["anchor", "globalVariables", "slotNumber"], 5],
			["a decimal word off its path", ["anchor", "timestamp"], "x"],
			["a decimal word's path below a key off it", ["anchor", "extra"], { globalVariables: { timestamp: "1" } }],
			["a decimal word's path spelled as one key", ["anchor", "globalVariables.timestamp"], "x"],
			["an address's hex off the coinbase's path", ["anchor", "lastArchive", "coinbase"], `0x${"1".repeat(40)}`],
			["a coinbase in upper case", ["anchor", "globalVariables", "coinbase"], `0x${"AB".repeat(20)}`],
			["a header leaf count as a decimal string", ["anchor", "lastArchive", "nextAvailableLeafIndex"], "5"],
			["an S1 anchor's header field in decimal", ["spends", 0, "creation", "s1Anchor", "header", "lastArchive", "root"], "1"],
			["an S1 anchor's sibling in decimal", ["spends", 0, "creation", "s1Anchor", "siblingPath", 0], "1"],
			["a tx effect field in decimal", [...tx, "txEffect", "txHash"], "1"],
			["a tx sibling in decimal", [...tx, "siblingPath", 0], "1"],
			["an over-long string at a path no schema names", ["memo"], overLong],
			["an over-long key no schema names", [overLong], 1],
		]
		const parsed = await Promise.all(rows.map(async ([, path, value]) => (await onTheWire(req, [[path, value]])).success))
		expect(Object.fromEntries(rows.map(([name], i) => [name, parsed[i]]))).toEqual(
			Object.fromEntries(rows.map(([name]) => [name, false])),
		)
		// An own `__proto__` key, as `JSON.parse` makes one; assigning one sets the prototype instead.
		const proto = JSON.parse(jsonStringify(req).replace('"anchor":{', '"anchor":{"__proto__":"x",'))
		expect(Object.hasOwn(proto.anchor, "__proto__")).toBe(true)
		expect((await ValidityRequestV1Schema.safeParseAsync(proto)).success, "a header string under __proto__").toBe(false)
		const settleWire = JSON.parse(jsonStringify(settle))
		expect(
			(await SettleRequestV2Schema.safeParseAsync({ ...settleWire, memo: overLong }).catch(() => ({ success: false }))).success,
		).toBe(false)
	})

	it("caps strings just past the longest one a request carries", async () => {
		const longest = (v: unknown): number =>
			typeof v === "string" ? v.length : v !== null && typeof v === "object" ? Math.max(0, ...Object.values(v).map(longest)) : 0
		const { request: settle } = await settleWorld(SYNTHETIC_CORE)
		const wire = (v: unknown) => JSON.parse(jsonStringify(v))
		const measured = Math.max(longest(wire(largestSettleRequest(settle))), longest(wire(await withEveryPart(await world(2)))))
		expect(measured).toBe(1580)
		expect(MAX_WIRE_STRING).toBeGreaterThan(measured)
	})

	it("raises no unhandled rejection when a request with an underivable address fails on a later field", async () => {
		const req = await withEveryPart(await world(1))
		const owner = req.spends[0]!.owner
		const unheard: unknown[] = []
		const listen = (e: unknown) => unheard.push(e)
		process.on("unhandledRejection", listen)
		try {
			// The owner's keys derive no address, and a later field fails synchronously, before that check settles.
			const parsed = await onTheWire(req, [
				[["spends", 0, "owner"], owner.toString().replace(owner.publicKeys.ivpkM.toBuffer().toString("hex"), "00".repeat(64))],
				[["claims", 0, "salt"], `0x${"ff".repeat(32)}`],
			])
			expect(parsed.success).toBe(false)
			await new Promise((settled) => setTimeout(settled, 500))
		} finally {
			process.off("unhandledRejection", listen)
		}
		expect(unheard).toEqual([])
	})

	it("checks every request part but a complete address synchronously, so no other check can outlive a failed parse", async () => {
		// A synchronous parse throws at the first promise any check returns, SDK schemas' included.
		const wire = (v: unknown) => JSON.parse(jsonStringify(v))
		const req = await withEveryPart(await world(1))
		const { request: settle } = await settleWorld(SYNTHETIC_CORE)
		const ancestor = { kind: "txBlockIsAncestorOfAnchor", archiveMembershipWitness: settle.tx.archiveMembershipWitness }
		expect(() => ValidityRequestV1Schema.parse(wire({ ...req, spends: [] }))).not.toThrow()
		expect(() => TxEffectsAtAnchorHintsSchema.parse(wire(req.spends[0]!.creation.tx))).not.toThrow()
		expect(() => TxEffectsAtAnchorHintsSchema.parse(wire({ ...req.spends[0]!.creation.tx, anchorRelation: ancestor }))).not.toThrow()
		expect(() => SettleRequestV2Schema.parse(wire(settle))).not.toThrow()
		expect(() => SpentNoteSchema.omit({ owner: true }).parse(wire(req.spends[0]))).not.toThrow()
		const inObjectForm = wire(req)
		inObjectForm.claims[0].message = { type: "Buffer", data: [...Buffer.from(inObjectForm.claims[0].message, "base64")] }
		expect(() => ValidityRequestV1Schema.parse({ ...inObjectForm, spends: [] })).not.toThrow()
		expect(() => CompleteAddressSchema.parse(req.spends[0]!.owner.toString())).toThrow(/asynchronous|Promise|async/i)
	})
})
