import { readFileSync } from "node:fs"
import { join } from "node:path"
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { BlockNumber } from "@aztec-labs/foundation/branded-types"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { SiblingPath } from "@aztec-labs/foundation/trees"
import { type ContractArtifact, FunctionSelector, getAllFunctionAbis } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import {
	type ContractInstanceWithAddress,
	computeContractAddressFromInstance,
	computeInitializationHashFromEncodedArgs,
} from "@aztec-labs/stdlib/contract"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { Capsule, ExecutionPayload } from "@aztec-labs/stdlib/tx"
import { registerSignerLeaf } from "@pp/bridge-spec/aztec/register-signer"
import vectors from "@pp/bridge-spec/vectors/v1.json" with { type: "json" }
import { publishedValidityV1, type ValidityBodyV1, type ValidityV1, validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { type ClaimsWorld, claimsWorld, type Deposit, expectedBody } from "@pp/tee-policy/fixtures/claims-world"
import type { L1ToL2Witness } from "@pp/tee-policy/policy-signer"
import { checkValidity } from "@pp/tee-policy/validity"
import type { Hex } from "viem"
import { generatePrivateKey, privateKeyToAccount, publicKeyToAddress, sign } from "viem/accounts"
import { describe, expect, it, vi } from "vitest"
import { aspRootRegistryArtifact } from "../asp-registry-artifact"
import { labelledTokenArtifact, tokenBridgeHubArtifact } from "../artifacts"
import { outputRandomness } from "../output-seed"
import type { RegistryClient } from "../factory-registry"
import type { ClaimDraft } from "./claim"
import { callPayload } from "./payload"
import {
	ASP_REGISTRY_CONSTRUCTOR,
	checkPublishedS1,
	claimsValidityRequest,
	HUB_CONSTRUCTOR,
	publishedS1,
	publishedSpendS1,
	type SpendS1Expectation,
	signerInAnchor,
	VALIDITY_ANCHOR_SLOT,
	VALIDITY_PAYLOAD_SLOT,
	validityCapsule,
	validityFromCapsule,
	type ValidityLink,
	type ValidityLinkContext,
	ValidityRequestError,
	validityLinkOf,
	type WitnessNode,
	withS1,
} from "./validity-request"

const CLASSES = { hub: tokenBridgeHubArtifact, token: labelledTokenArtifact }
const SEED = new Fr(0x5eedn)

const codeOf = (p: Promise<unknown>) =>
	p.then(
		() => undefined,
		(e) => (e instanceof ValidityRequestError ? e.code : `threw ${e}`),
	)

/** Two deposits a single account claims in one transaction. */
async function oneRecipientWorld(): Promise<ClaimsWorld> {
	const recipient = await AztecAddress.random()
	const deposit = (i: bigint): Deposit => ({
		recipient,
		label: 1000n + i,
		amount: 25n + i,
		salt: 0x5a17n + i,
		changePrecommitment: 0xc0de0n + i,
		nullifier: 0x0dd0n + i,
	})
	return claimsWorld(CLASSES, [deposit(0n), deposit(1n)])
}

/** A node over `w`'s anchor that holds exactly its register and bridge messages, each answer changed by `edit`. */
function nodeOver(w: ClaimsWorld, edit: (key: string, w: L1ToL2Witness) => L1ToL2Witness | undefined = (_, x) => x): WitnessNode {
	const leaves = new Map([
		[w.register.toString(), w.request.proof.register],
		...w.keys.map((k, i) => [k.toString(), w.request.claims[i]!.message] as const),
	])
	return {
		getL1ToL2MessageMembershipWitness: async (block, key) => {
			const at = typeof block === "object" && "hash" in block ? block.hash : undefined
			if (!at || !(await w.anchor.hash()).equals(at)) return undefined
			const found = leaves.get(key.toString())
			const answer = found && edit(key.toString(), found)
			return (
				answer && [
					answer.leafIndex,
					new SiblingPath(
						L1_TO_L2_MSG_TREE_HEIGHT,
						answer.siblingPath.map((f) => f.toBuffer()),
					),
				]
			)
		},
	}
}

const linkOf = (w: ClaimsWorld): ValidityLink => {
	const { register, ...proof } = w.request.proof
	return { core: w.core, proof, registerKey: w.register, registerIndex: register.leafIndex }
}

const draftsOf = (w: ClaimsWorld): ClaimDraft[] =>
	w.deposits.map((d, i) => ({
		claimSalt: d.salt,
		label: d.label,
		changePrecommitment: d.changePrecommitment,
		nullifier: d.nullifier,
		amount: d.amount,
		messageKey: w.keys[i]!.toString() as Hex,
		leafIndex: w.request.claims[i]!.message.leafIndex,
	}))

const build = (w: ClaimsWorld, node = nodeOver(w)) =>
	claimsValidityRequest(node, linkOf(w), draftsOf(w), { recipient: w.deposits[0]!.recipient, seed: SEED, anchor: w.anchor })

describe("claimsValidityRequest", () => {
	it("builds the request the policy signs: the world's own claims, claim i minting output i under the seed", async () => {
		const w = await oneRecipientWorld()
		const built = await build(w)
		const randomness = await Promise.all(w.deposits.map((_, i) => outputRandomness(SEED, i)))
		expect(built).toEqual({ ...w.request, outputs: w.request.outputs.map((o, i) => ({ ...o, randomness: randomness[i] })) })
		expect(await checkValidity(built)).toEqual(await expectedBody({ ...w, request: built }))
	})

	it("refuses a node without a message at the anchor, or whose witness sits at another leaf or folds elsewhere", async () => {
		const w = await oneRecipientWorld()
		const claimKey = w.keys[1]!.toString()
		const only = (key: string, f: (x: L1ToL2Witness) => L1ToL2Witness | undefined) => (k: string, x: L1ToL2Witness) =>
			k === key ? f(x) : x
		const moved = (x: L1ToL2Witness) => ({ ...x, leafIndex: x.leafIndex + 1n }) as L1ToL2Witness
		const bent = (x: L1ToL2Witness) => ({ ...x, siblingPath: [new Fr(7n), ...x.siblingPath.slice(1)] }) as L1ToL2Witness
		expect(
			await codeOf(
				build(
					w,
					nodeOver(
						w,
						only(claimKey, () => undefined),
					),
				),
			),
		).toBe("MESSAGE_NOT_IN_ANCHOR")
		expect(
			await codeOf(
				build(
					w,
					nodeOver(
						w,
						only(w.register.toString(), () => undefined),
					),
				),
			),
		).toBe("MESSAGE_NOT_IN_ANCHOR")
		expect(await codeOf(build(w, nodeOver(w, only(claimKey, moved))))).toBe("NODE_INCONSISTENT")
		expect(await codeOf(build(w, nodeOver(w, only(claimKey, bent))))).toBe("NODE_INCONSISTENT")
	})

	it("refuses empty claims, a zero seed and an out-of-range draft before any read, naming no value", async () => {
		const w = await oneRecipientWorld()
		const unread: WitnessNode = {
			getL1ToL2MessageMembershipWitness: () => {
				throw new Error("read")
			},
		}
		const salt = Fr.MODULUS + 0x5a17n
		const [d0, d1] = draftsOf(w) as [ClaimDraft, ClaimDraft]
		const o = { recipient: w.deposits[0]!.recipient, seed: SEED, anchor: w.anchor }
		const refusal = (claims: ClaimDraft[], seed = SEED) =>
			claimsValidityRequest(unread, linkOf(w), claims, { ...o, seed }).catch((e: Error) => e)
		for (const e of [await refusal([]), await refusal([d0, d1], Fr.ZERO), await refusal([d0, { ...d1, claimSalt: salt }])]) {
			expect(e).toBeInstanceOf(ValidityRequestError)
			expect((e as ValidityRequestError).code).toBe("INPUT_INVALID")
			expect(String(e)).not.toContain(salt.toString(16))
		}
		const tree = 1n << BigInt(L1_TO_L2_MSG_TREE_HEIGHT)
		const out: Partial<ClaimDraft>[] = [
			{ label: 0n },
			{ label: Fr.MODULUS },
			{ changePrecommitment: Fr.MODULUS },
			{ nullifier: -1n },
			{ amount: 0n },
			{ amount: 1n << 128n },
			{ leafIndex: -1n },
			{ leafIndex: tree },
			{ messageKey: "0x12" },
			{ messageKey: `0x${Fr.MODULUS.toString(16).padStart(64, "0")}` },
		]
		const code = (change: Partial<ClaimDraft>) => codeOf(claimsValidityRequest(unread, linkOf(w), [d0, { ...d1, ...change }], o))
		for (const change of out) expect(await code(change), Object.keys(change)[0]).toBe("INPUT_INVALID")
		// The bounds themselves pass the input check and reach the node.
		for (const change of [{ amount: (1n << 128n) - 1n }, { leafIndex: tree - 1n }, { label: 1n }])
			expect(String(await refusal([d0, { ...d1, ...change }]))).toContain("read")
	})

	it("builds from what it checked, whatever the caller changes while a read is pending", async () => {
		const w = await oneRecipientWorld()
		const drafts = draftsOf(w)
		const link = linkOf(w)
		const salt = drafts[1]!.claimSalt
		const { constructorArgs, publicKeys } = link.proof.hubPreimage
		const [registry, args, keys] = [link.core.teeRegistry, [...constructorArgs], publicKeys.toBuffer()]
		const inner = nodeOver(w)
		const node: WitnessNode = {
			getL1ToL2MessageMembershipWitness: (block, key) => {
				drafts[1]!.claimSalt = Fr.MODULUS + 1n
				link.core.teeRegistry = "0x0000000000000000000000000000000000000bad"
				link.proof.hubPreimage.constructorArgs.pop()
				link.proof.hubPreimage.publicKeys.npkMHash = new Fr(7n)
				return inner.getL1ToL2MessageMembershipWitness(block, key)
			},
		}
		const built = await claimsValidityRequest(node, link, drafts, {
			recipient: w.deposits[0]!.recipient,
			seed: SEED,
			anchor: w.anchor,
		})
		expect(built.claims[1]!.salt.toBigInt()).toBe(salt)
		const hub = built.proof.hubPreimage
		expect([built.core.teeRegistry, hub.constructorArgs, hub.publicKeys.toBuffer()]).toEqual([registry, args, keys])
	})

	it("derives the hub and the ASP registry as the compiled classes do", async () => {
		const selector = async (a: ContractArtifact) => {
			const c = getAllFunctionAbis(a).find((f) => f.isInitializer)!
			return (await FunctionSelector.fromNameAndParameters(c.name, c.parameters)).toString()
		}
		expect(HUB_CONSTRUCTOR.toString()).toBe(await selector(tokenBridgeHubArtifact))
		expect(ASP_REGISTRY_CONSTRUCTOR.toString()).toBe(await selector(aspRootRegistryArtifact))
	})
})

describe("validityLinkOf", () => {
	const FACTORY = "0xfac0000000000000000000000000000000000fac"
	const TOKEN_CLASS = new Fr(0x70c1n)

	/** An instance initialized by `selector` over `args`, at the address it derives. */
	async function instance(selector: FunctionSelector, args: Fr[], salt: Fr, deployer = AztecAddress.ZERO) {
		const preimage = {
			version: 2 as const,
			salt,
			deployer,
			originalContractClassId: TOKEN_CLASS.add(salt),
			currentContractClassId: TOKEN_CLASS.add(salt),
			initializationHash: await computeInitializationHashFromEncodedArgs(selector, args),
			immutablesHash: Fr.ZERO,
			publicKeys: PublicKeys.default(),
		}
		return { ...preimage, address: await computeContractAddressFromInstance(preimage) }
	}

	/** A deployment whose ASP registry was deployed with `roles` by its admin, and the context that reads it. */
	async function deployment() {
		const [admin, poster, birthIntake] = await Promise.all([0, 1, 2].map(() => AztecAddress.random()))
		const asp = { aspSigner: "0x000000000000000000000000000000000000a5a5" as Hex, aspWindowSec: 900 }
		const roles = [admin!, poster!, birthIntake!].map((a) => a.toField())
		const args = [...roles, new Fr(BigInt(asp.aspSigner)), new Fr(asp.aspWindowSec)]
		const registry = await instance(ASP_REGISTRY_CONSTRUCTOR, args, new Fr(1n), admin)
		const token = { ...(await instance(HUB_CONSTRUCTOR, [], new Fr(2n))), originalContractClassId: TOKEN_CLASS }
		token.address = await computeContractAddressFromInstance(token)
		const tee = { teeRegistry: "0x7e00000000000000000000000000000000000007" as Hex, teeL2Recipient: `0x${"11".repeat(32)}` as Hex }
		const hubArgs = [
			TOKEN_CLASS,
			new Fr(BigInt(FACTORY)),
			registry.address.toField(),
			...[tee.teeRegistry, tee.teeL2Recipient].map((v) => new Fr(BigInt(v))),
		]
		const hub = await instance(HUB_CONSTRUCTOR, hubArgs, new Fr(BigInt(FACTORY)))
		const held = new Map<string, ContractInstanceWithAddress>([registry, token, hub].map((i) => [i.address.toString(), i]))
		const registration = {
			portal: "0xb0b0000000000000000000000000000000000b0b",
			decimals: 6,
			registerIndex: 3n,
			nameWord: `0x00${"41".repeat(31)}`,
			symbolWord: `0x00${"42".repeat(31)}`,
			registerKey: `0x${"0c".repeat(32)}`,
		}
		const hex = (a: AztecAddress) => a.toString() as Hex
		const c: ValidityLinkContext = {
			manifest: {
				chainId: 31337,
				pool: { asset: "0xe200000000000000000000000000000000000e20" },
				bridge: {
					factory: FACTORY,
					portal: registration.portal as Hex,
					hub: hex(hub.address),
					token: hex(token.address),
					registry: hex(registry.address),
					registryArgs: { admin: hex(admin!), poster: hex(poster!), birthIntake: hex(birthIntake!), ...asp },
					...tee,
				},
			},
			rollupVersion: 1n,
			reader: { readContract: async () => registration } as unknown as RegistryClient,
			node: { getContract: async (a) => held.get(a.toString()) },
		}
		return { c, hub, token, registry, args, hubArgs, held, registration }
	}

	it("links the deployment: the hub's and the registry's deploy-time arguments, checked against the node's instances", async () => {
		const { c, hub, registry, args, hubArgs } = await deployment()
		const link = await validityLinkOf(c)
		expect(link.core).toEqual({
			...c.manifest.bridge,
			chainId: 31337n,
			rollupVersion: 1n,
			factory: undefined,
			registry: undefined,
			registryArgs: undefined,
		})
		expect(link.proof.hubPreimage).toEqual({
			salt: hub.salt,
			deployer: hub.deployer,
			contractClassId: hub.originalContractClassId,
			publicKeys: hub.publicKeys,
			constructorArgs: hubArgs,
		})
		expect(link.proof.aspRegistryPreimage.constructorArgs).toEqual(args)
		expect(link.proof.aspRegistryPreimage.deployer).toEqual(registry.deployer)
		expect([link.registerKey.toString(), link.registerIndex]).toEqual([`0x${"0c".repeat(32)}`, 3n])
	})

	it("refuses a node instance that does not derive its address, a rotated role, a pin the hub does not hold, and a manifest without the deploy record", async () => {
		const { c, hub, token, held, args } = await deployment()
		const lying = (i: ContractInstanceWithAddress) => ({
			...c,
			node: { getContract: async (a: AztecAddress) => (a.equals(i.address) ? { ...i, salt: new Fr(99n) } : held.get(a.toString())) },
		})
		expect(await codeOf(validityLinkOf(lying(hub)))).toBe("NODE_INCONSISTENT")
		expect(await codeOf(validityLinkOf(lying(token)))).toBe("NODE_INCONSISTENT")
		const b = c.manifest.bridge!
		const rotated = (await AztecAddress.random()).toString() as Hex
		// The bot's current roles are never read: the deploy record alone links the registry.
		const current = { ...c.manifest, bot: { url: "http://127.0.0.1:1", poster: rotated, birthIntake: rotated } }
		expect((await validityLinkOf({ ...c, manifest: current })).proof.aspRegistryPreimage.constructorArgs).toEqual(args)
		// A record that names other roles than the registry was deployed with does not derive it.
		const misrecorded = { ...b, registryArgs: { ...b.registryArgs!, poster: rotated } }
		expect(await codeOf(validityLinkOf({ ...c, manifest: { ...c.manifest, bridge: misrecorded } }))).toBe("INSTANCE_MISMATCH")
		// The hub holds the pair it was deployed with, so a pin naming another recipient is not its link.
		const repinned = { ...b, teeL2Recipient: `0x${"12".repeat(32)}` as Hex }
		expect(await codeOf(validityLinkOf({ ...c, manifest: { ...c.manifest, bridge: repinned } }))).toBe("INSTANCE_MISMATCH")
		const { registryArgs: _, ...unrecorded } = b
		expect(await codeOf(validityLinkOf({ ...c, manifest: { ...c.manifest, bridge: unrecorded } }))).toBe("MANIFEST_INCOMPLETE")
		// A record from before the registry took the ASP key and window names no registry the policy binds.
		const { aspSigner: __, aspWindowSec: ___, ...roles } = b.registryArgs!
		const beforeAsp = { ...b, registryArgs: roles }
		expect(await codeOf(validityLinkOf({ ...c, manifest: { ...c.manifest, bridge: beforeAsp } }))).toBe("MANIFEST_INCOMPLETE")
	})

	it("refuses a factory register message or leaf the L1→L2 tree cannot hold", async () => {
		const { c, registration } = await deployment()
		const reading = (r: Partial<typeof registration>) =>
			validityLinkOf({ ...c, reader: { readContract: async () => ({ ...registration, ...r }) } as unknown as RegistryClient })
		const tree = 1n << BigInt(L1_TO_L2_MSG_TREE_HEIGHT)
		expect((await reading({ registerIndex: tree - 1n })).registerIndex).toBe(tree - 1n)
		const outside = [{ registerIndex: -1n }, { registerIndex: tree }, { registerKey: `0x${Fr.MODULUS.toString(16)}` }]
		for (const r of [...outside, { registerKey: `0x${"0c".repeat(31)}` }]) expect(await codeOf(reading(r))).toBe("NODE_INCONSISTENT")
	})
})

describe("publishedS1", () => {
	/** A world's request, and the S1 `privateKey` signs for it. */
	async function signedBy(privateKey: Hex) {
		const w = await oneRecipientWorld()
		const body = (await expectedBody(w)) as ValidityBodyV1
		const signature = await sign({ hash: validityDigestV1(body), privateKey, to: "hex" })
		return { request: w.request, signed: { ...body, signer: privateKeyToAccount(privateKey).address, signature } }
	}
	type Signed = Awaited<ReturnType<typeof signedBy>>["signed"]
	/** What the transaction publishes for `signed`: the key in place of the address, and the registration's leaf. */
	const published = ({ signer: _, ...s }: Signed, privateKey: Hex, registrationLeafIndex: bigint) => ({
		...s,
		signerKey: `0x${privateKeyToAccount(privateKey).publicKey.slice(4)}`,
		registrationLeafIndex,
	})
	const leafOf = (privateKey: Hex, index = 41n) => ({ tee: privateKeyToAccount(privateKey).address, index })

	// Fails if the S1 is published at a leaf another enclave's registration was checked for, or at one no L1→L2 tree has:
	// the index would locate another key's registration than the one that signed, or none.
	it("publishes at the checked leaf, and refuses a signature by another key, by another enclave than the leaf's, or a leaf outside the tree", async () => {
		const privateKey = generatePrivateKey()
		const { signed, request } = await signedBy(privateKey)
		expect(await publishedS1(leafOf(privateKey), signed, request)).toEqual(published(signed, privateKey, 41n))
		// The signer's address is not published, so its spelling is not either.
		const named = { ...signed, signer: `0X${signed.signer.slice(2)}` as Hex }
		expect(await publishedS1(leafOf(privateKey), named, request)).toEqual(published(signed, privateKey, 41n))
		const other = privateKeyToAccount(generatePrivateKey()).address
		expect(await codeOf(publishedS1(leafOf(privateKey), { ...signed, signer: other }, request))).toBe("S1_INVALID")
		expect(await codeOf(publishedS1({ tee: other, index: 41n }, signed, request))).toBe("S1_INVALID")
		for (const index of [-1n, 1n << BigInt(L1_TO_L2_MSG_TREE_HEIGHT)])
			expect(await codeOf(publishedS1(leafOf(privateKey, index), signed, request))).toBe("S1_INVALID")
	})

	it("refuses a body out of the wire format's ranges, and checks what it was given at the call", async () => {
		const privateKey = generatePrivateKey()
		const { signed, request } = await signedBy(privateKey)
		const leaf = leafOf(privateKey)
		expect(await codeOf(publishedS1(leaf, { ...signed, linkHash: `0x${"ff".repeat(33)}` }, request))).toBe("S1_INVALID")
		const changed = { ...signed, requiredNullifiers: [...signed.requiredNullifiers] }
		const moving = { ...leaf }
		const pending = publishedS1(moving, changed, request)
		changed.requiredNullifiers.push(changed.requiredNullifiers[0]!)
		moving.index = 42n
		expect(await pending).toMatchObject({ requiredNullifiers: signed.requiredNullifiers, registrationLeafIndex: 41n })
	})

	it("refuses a valid S1 that answers another request, or a request the policy refuses", async () => {
		const privateKey = generatePrivateKey()
		const { signed, request } = await signedBy(privateKey)
		const leaf = leafOf(privateKey)
		const { request: another } = await signedBy(privateKey)
		expect(await codeOf(publishedS1(leaf, signed, another))).toBe("S1_INVALID")
		expect(await codeOf(publishedS1(leaf, signed, { ...request, kind: "screened" }))).toBe("S1_INVALID")
		// Checked against the request as given, whatever the caller changes once the call is made.
		const live = { ...request }
		const pending = publishedS1(leaf, signed, live)
		live.outputs = []
		expect((await pending).siloedNoteHashes).toEqual(signed.siloedNoteHashes)
		const stale: typeof request = { ...request, outputs: [] }
		const later = publishedS1(leaf, signed, stale)
		stale.outputs = request.outputs
		expect(await codeOf(later)).toBe("S1_INVALID")
	})

	it("refuses a response of another shape", async () => {
		const privateKey = generatePrivateKey()
		const { signed, request } = await signedBy(privateKey)
		const { requiredNullifiers: _, ...listless } = signed
		const shapes: unknown[] = [
			listless,
			{ ...signed, siloedNoteHashes: [1n] },
			{ ...signed, signature: { r: 1n, s: 1n, v: 27n } },
			{ ...signed, signature: `0X${signed.signature.slice(2)}` },
			{ ...signed, kind: "transfer" },
			null,
		]
		for (const shape of shapes) expect(await codeOf(publishedS1(leafOf(privateKey), shape as never, request))).toBe("S1_INVALID")
	})
})

describe("signerInAnchor", () => {
	const TEE = privateKeyToAccount(generatePrivateKey()).address
	const tree = (next: bigint) => ({ state: { l1ToL2MessageTree: { nextAvailableLeafIndex: Number(next) } } }) as never

	// Fails if a registration the registry does not hold, or a leaf no L1→L2 tree has, reads as one the anchor holds.
	it("returns the leaf it found in the anchor, and refuses an unregistered signer and a leaf outside the tree", async () => {
		const key = `0x${"ab".repeat(32)}` as Hex
		expect(await signerInAnchor(readerOf(key, 41n), REGISTRY, TEE, tree(42n))).toEqual({ tee: TEE, index: 41n })
		expect(await codeOf(signerInAnchor(readerOf(key, 41n), REGISTRY, TEE, tree(41n)))).toBe("SIGNER_NOT_IN_ANCHOR")
		expect(await codeOf(signerInAnchor(readerOf(`0x${"00".repeat(32)}`, 0n), REGISTRY, TEE, tree(42n)))).toBe("SIGNER_UNREGISTERED")
		const size = 1n << BigInt(L1_TO_L2_MSG_TREE_HEIGHT)
		for (const index of [-1n, size])
			expect(await codeOf(signerInAnchor(readerOf(key, index), REGISTRY, TEE, tree(size)))).toBe("NODE_INCONSISTENT")
	})
})

describe("withS1", () => {
	const TOKEN = AztecAddress.fromBigIntUnsafe(0x70c3n)
	const OTHER = AztecAddress.fromBigIntUnsafe(0x07e5n)
	/** A world, and the S1 its request was signed for, which names `w.anchor`. */
	async function anchored() {
		const w = await oneRecipientWorld()
		const body = (await expectedBody(w)) as ValidityBodyV1
		const privateKey = generatePrivateKey()
		const signature = await sign({ hash: validityDigestV1(body), privateKey, to: "hex" })
		const signer = privateKeyToAccount(privateKey).address
		return { w, s1: publishedValidityV1({ ...body, signer, signature }, 0n) }
	}

	it("binds the anchor capsule's slot to the token's source", () => {
		const nr = readFileSync(join(import.meta.dirname, "../../../../contracts/bridge/aztec/labelled_token/src/validity.nr"), "utf8")
		const name = /VALIDITY_ANCHOR_CAPSULE: Field = sha256_to_field\("([^"]+)"/.exec(nr)?.[1]
		expect(name).toBe("PP_LABELLED_TOKEN::VALIDITY_ANCHOR")
		expect(VALIDITY_ANCHOR_SLOT.equals(sha256ToField([Buffer.from(name as string)]))).toBe(true)
	})

	it("names the block of the header the S1 was requested at, beside the S1 as given, after the payload's calls", async () => {
		const { w, s1 } = await anchored()
		const given = structuredClone(s1)
		const own = await callPayload(labelledTokenArtifact, OTHER, "open_request", [])
		const pending = withS1(own, TOKEN, s1, w.anchor)
		s1.registrationLeafIndex += 1n
		own.capsules.push(new Capsule(TOKEN, VALIDITY_ANCHOR_SLOT, [new Fr(9)]))
		const published = await pending
		const at = (slot: Fr) => published.capsules.filter((c) => c.contractAddress.equals(TOKEN) && c.storageSlot.equals(slot))
		expect(at(VALIDITY_ANCHOR_SLOT).map((c) => c.data.map((f) => f.toBigInt()))).toEqual([[BigInt(w.anchor.getBlockNumber())]])
		expect(at(VALIDITY_PAYLOAD_SLOT)).toEqual([validityCapsule(TOKEN, given)])
		// The token loads both capsules with a zero scope, which an unscoped capsule maps to.
		expect(
			at(VALIDITY_PAYLOAD_SLOT)
				.concat(at(VALIDITY_ANCHOR_SLOT))
				.map((c) => c.scope),
		).toEqual([undefined, undefined])
		expect(published.calls.map((c) => [c.to.toString(), c.name])).toEqual([
			[OTHER.toString(), "open_request"],
			[TOKEN.toString(), "emit_validity"],
		])
	})

	it("refuses a header that does not hash to the S1's anchor, whatever hash it cached", async () => {
		const { w, s1 } = await anchored()
		const next = w.anchor.clone()
		await next.hash()
		next.globalVariables.blockNumber = BlockNumber(6)
		await expect(withS1(ExecutionPayload.empty(), TOKEN, s1, next)).rejects.toThrow("the anchor header is not the S1's anchor")
	})

	it.each([
		["payload", VALIDITY_PAYLOAD_SLOT],
		["anchor", VALIDITY_ANCHOR_SLOT],
	])("refuses a payload that already carries the token's %s capsule", async (_, slot) => {
		const { w, s1 } = await anchored()
		const carrying = new ExecutionPayload([], [], [new Capsule(TOKEN, slot, [new Fr(1)])])
		await expect(withS1(carrying, TOKEN, s1, w.anchor)).rejects.toThrow("the payload already carries an S1 for this token")
	})
})

/** `body` signed by `privateKey`, as the enclave answers it. */
async function signedBody(body: ValidityBodyV1, privateKey: Hex) {
	const signature = await sign({ hash: validityDigestV1(body), privateKey, to: "hex" })
	return { ...body, signer: privateKeyToAccount(privateKey).address, signature }
}
const readerOf = (key: Hex, index: bigint) =>
	({ readContract: async () => [key, index] }) as unknown as Parameters<typeof checkPublishedS1>[0]
const REGISTRY = "0x7e00000000000000000000000000000000000007"

describe("validityFromCapsule", () => {
	const TOKEN = AztecAddress.fromBigIntUnsafe(0x70c3n)
	const data = async () => {
		const w = await oneRecipientWorld()
		const s1 = publishedValidityV1(await signedBody((await expectedBody(w)) as ValidityBodyV1, generatePrivateKey()), 41n)
		return { s1, data: validityCapsule(TOKEN, s1).data }
	}

	it("reads back the S1 validityCapsule writes", async () => {
		const { s1, data: fields } = await data()
		expect(validityFromCapsule(fields)).toEqual(s1)
	})

	it("refuses another length, a length out of the bound, a non-zero pad, and a prefix that is no payload", async () => {
		const { data: fields } = await data()
		const max = fields.length - 1
		const length = Number(fields[max]!.toBigInt())
		const at = (i: number, v: bigint) => fields.map((f, j) => (j === i ? new Fr(v) : f))
		const refused = [
			fields.slice(1),
			[...fields, Fr.ZERO],
			at(max, 0n),
			at(max, BigInt(max) + 1n),
			at(length, 1n),
			at(max - 1, 1n),
			at(max, BigInt(length) - 1n),
			at(max, BigInt(length) + 1n),
		]
		for (const r of refused) expect(validityFromCapsule(r)).toBeUndefined()
	})
})

describe("checkPublishedS1", () => {
	/** The last leaf the world's anchor holds: its L1→L2 tree ends at the second deposit's message, leaf 11. */
	const HELD = 11n
	/** A world's request, the S1 published for it at leaf `at`, and a reader holding that key's registration there. */
	async function world(privateKey = generatePrivateKey(), at = HELD) {
		const w = await oneRecipientWorld()
		const signed = await signedBody((await expectedBody(w)) as ValidityBodyV1, privateKey)
		const publicKey = Buffer.from(privateKeyToAccount(privateKey).publicKey.slice(4), "hex")
		const leaf = async (index: bigint) => (await registerSignerLeaf(w.core, publicKey, index)).toString() as Hex
		return {
			request: w.request,
			s1: publishedValidityV1(signed, at),
			tee: signed.signer,
			leaf,
			registered: readerOf(await leaf(at), at),
		}
	}

	it("passes the S1 the enclave registered at its leaf signed for the request, as given at the call", async () => {
		const { request, s1, tee, registered } = await world()
		await expect(
			checkPublishedS1(registered, REGISTRY, tee.toUpperCase().replace("0X", "0x") as Hex, s1, request),
		).resolves.toBeUndefined()
		const live = { ...request }
		const given = structuredClone(s1)
		const pending = checkPublishedS1(registered, REGISTRY, tee, given, live)
		live.outputs = []
		given.registrationLeafIndex = HELD - 1n
		await expect(pending).resolves.toBeUndefined()
	})

	it("refuses another enclave, a signature that does not verify, another leaf, another key and another body", async () => {
		const privateKey = generatePrivateKey()
		const { request, s1, tee, leaf, registered } = await world(privateKey)
		const other = privateKeyToAccount(generatePrivateKey()).address
		const { signature: forged } = await signedBody({ ...s1, linkHash: `0x${"ab".repeat(32)}` }, privateKey)
		const { request: another } = await world(privateKey)
		const otherLeaf = readerOf(await leaf(HELD + 1n), HELD)
		// Each check starts when the loop reaches it: one started early can reject before it is awaited, unhandled.
		const cases: [() => Promise<void>, string][] = [
			[() => checkPublishedS1(registered, REGISTRY, other, s1, request), "S1_INVALID"],
			[() => checkPublishedS1(registered, REGISTRY, tee, { ...s1, signature: forged }, request), "S1_INVALID"],
			[() => checkPublishedS1(registered, REGISTRY, tee, { ...s1, registrationLeafIndex: HELD - 1n }, request), "S1_INVALID"],
			[() => checkPublishedS1(otherLeaf, REGISTRY, tee, s1, request), "SIGNER_UNREGISTERED"],
			[() => checkPublishedS1(readerOf(`0x${"00".repeat(32)}`, 0n), REGISTRY, tee, s1, request), "SIGNER_UNREGISTERED"],
			[() => checkPublishedS1(registered, REGISTRY, tee, s1, another), "S1_INVALID"],
		]
		for (const [check, code] of cases) expect(await codeOf(check())).toBe(code)
	})

	// Fails if a wallet sends an S1 whose key's registration its anchor's L1→L2 tree does not hold yet: a recipient's
	// wallet would find no registration for it there.
	it("refuses a registration at the anchor tree's next leaf, and passes one below it", async () => {
		const next = await world(undefined, HELD + 1n)
		expect(await codeOf(checkPublishedS1(next.registered, REGISTRY, next.tee, next.s1, next.request))).toBe("SIGNER_NOT_IN_ANCHOR")
		const last = await world(undefined, HELD)
		await expect(checkPublishedS1(last.registered, REGISTRY, last.tee, last.s1, last.request)).resolves.toBeUndefined()
	})

	it("refuses, before any L1 read, an S1 whose signature ECDSA takes only modulo n: its rebuilt point's x is r + n", async () => {
		const { request } = await world()
		// The spec's first `validitySignature` vector, which every reader refuses for that reason alone.
		const { accepted: _, registrationLeafIndex, ...row } = vectors.validitySignature[0]!
		const s1 = { ...row, registrationLeafIndex: BigInt(registrationLeafIndex) } as ValidityV1
		const tee = publicKeyToAddress(`0x04${s1.signerKey.slice(2)}`)
		const read = vi.fn(async () => [`0x${"00".repeat(32)}`, 0n])
		const reader = { readContract: read } as unknown as Parameters<typeof checkPublishedS1>[0]
		expect(await codeOf(checkPublishedS1(reader, REGISTRY, tee, s1, request))).toBe("S1_INVALID")
		expect(read).not.toHaveBeenCalled()
	})
})

describe("publishedSpendS1", () => {
	const word = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}` as Hex
	const body: ValidityBodyV1 = {
		kind: "ragequit",
		linkHash: word(0x11n),
		anchorBlockHash: word(0xa0n),
		requiredNullifiers: [word(0x5100n)],
		siloedNoteHashes: [word(0x7e00n)],
		exitMessageHashes: [word(0xe1n), word(0xe2n)],
	}
	const privateKey = generatePrivateKey()
	const tee = privateKeyToAccount(privateKey).address
	const expected: SpendS1Expectation = {
		kind: "ragequit",
		tee,
		linkHash: body.linkHash,
		anchorHash: body.anchorBlockHash,
		exitMessageHashes: body.exitMessageHashes,
	}
	const leaf = { tee, index: 41n }

	it("publishes the enclave's answer to what the page asked, at the leaf checked for it", async () => {
		const signed = await signedBody(body, privateKey)
		const { signer: _, ...rest } = signed
		const s1: ValidityV1 = { ...rest, signerKey: `0x${privateKeyToAccount(privateKey).publicKey.slice(4)}`, registrationLeafIndex: 41n }
		expect(await publishedSpendS1(leaf, signed, expected)).toEqual(s1)
		const upper = (h: Hex) => `0x${h.slice(2).toUpperCase()}` as Hex
		const spelled = {
			...expected,
			tee: upper(tee),
			linkHash: upper(body.linkHash),
			exitMessageHashes: body.exitMessageHashes.map(upper),
		}
		expect(await publishedSpendS1(leaf, signed, spelled)).toEqual(s1)
		// A screened transfer's S1 lists no exit message.
		const transfer = await signedBody({ ...body, kind: "screened", exitMessageHashes: [] }, privateKey)
		const asked: SpendS1Expectation = { ...expected, kind: "screened", exitMessageHashes: [] }
		expect(await publishedSpendS1(leaf, transfer, asked)).toMatchObject({ kind: "screened", exitMessageHashes: [] })
		await expect(publishedSpendS1(leaf, signed, { ...asked, exitMessageHashes: body.exitMessageHashes })).rejects.toThrow()
	})

	it("refuses another signer, kind, link, anchor or exits, and a leaf checked for another enclave", async () => {
		const signed = await signedBody(body, privateKey)
		const other = privateKeyToAccount(generatePrivateKey()).address
		const [e1, e2] = body.exitMessageHashes as [Hex, Hex]
		const screened = await signedBody({ ...body, kind: "screened" }, privateKey)
		const cases: [() => Promise<unknown>, string][] = [
			[() => publishedSpendS1(leaf, signed, { ...expected, tee: other }), "S1_INVALID"],
			[() => publishedSpendS1(leaf, { ...signed, signer: other }, { ...expected, tee: other }), "S1_INVALID"],
			[() => publishedSpendS1(leaf, screened, expected), "S1_INVALID"],
			[() => publishedSpendS1(leaf, signed, { ...expected, linkHash: word(0x12n) }), "S1_INVALID"],
			[() => publishedSpendS1(leaf, signed, { ...expected, anchorHash: word(0xa1n) }), "S1_INVALID"],
			[() => publishedSpendS1(leaf, signed, { ...expected, exitMessageHashes: [e2, e1] }), "S1_INVALID"],
			[() => publishedSpendS1(leaf, signed, { ...expected, exitMessageHashes: [e1] }), "S1_INVALID"],
			[() => publishedSpendS1(leaf, signed, { ...expected, exitMessageHashes: [e1, e2, e2] }), "S1_INVALID"],
			[() => publishedSpendS1({ tee: other, index: 41n }, signed, expected), "S1_INVALID"],
		]
		for (const [check, code] of cases) expect(await codeOf(check())).toBe(code)
	})
})
