/**
 * A synthetic deployment and anchor for claims requests, built the way the chain builds them: the hub and token at
 * the addresses the compiled classes derive, the factory's `register` message and each bridge message in the anchor's
 * real L1→L2 tree, and every message hash through the client's own derivation. Nothing here is a recording.
 */
import { L1_TO_L2_MSG_TREE_HEIGHT } from "@aztec-labs/constants"
import { BlockNumber, TreeLeafIndex } from "@aztec-labs/foundation/branded-types"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import type { ContractArtifact, FunctionSelector } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { CompleteAddress, computeContractAddressFromInstance, computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { computeSecretHash } from "@aztec-labs/stdlib/hash"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees"
import { BlockHeader, GlobalVariables, PartialStateReference, StateReference } from "@aztec-labs/stdlib/tx"
import { aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import { bridgeMessageKey, claimNullifier, type LinkCore, labelledNoteHash, siloedNoteHash, siloedNullifier } from "@pp/bridge-spec/aztec"
import { hubInstance } from "@pp/bridge-spec/aztec/hub-address"
import { linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { hubTokenConstructor, hubTokenInstance } from "@pp/bridge-spec/aztec/hub-token-address"
import { registerContentHash, toWord, utf8 } from "@pp/bridge-spec/aztec/register-hash"
import { registerSecretHash } from "@pp/bridge-spec/aztec/register-signer"
import { deriveTokenClaimSecret } from "@pp/bridge-spec/claim-secret"
import { changeCommitment } from "@pp/bridge-spec/hash"
import { ASP_REGISTRY_CONSTRUCTOR } from "../src/link"
import type { ClaimInput, CreatedNote, InstancePreimage, SpentNote, ValidityRequestV1 } from "../src/policy-signer"
import { SYNTHETIC_CORE, seededSigner, settleWorld, sparseTree } from "./synthetic"

type Hex = `0x${string}`

/** The compiled hub and token, whose constructors fix the addresses the link check derives; a test loads them. */
export type Classes = { hub: ContractArtifact; token: ContractArtifact }

const FACTORY = "0xfac0000000000000000000000000000000000fac"
export const ERC20 = "0xe200000000000000000000000000000000000e20"
export const PORTAL = "0xb0b0000000000000000000000000000000000b0b"
const TOKEN_CLASS = new Fr(0x70c1n)
/** The ASP key the deployment's registry was deployed with, from a public seed: fixtures sign its records. */
export const ASP_KEY = seededSigner("pp.fixture.asp.signer.v1")
/** The ASP key's address and the window the deployment's registry was deployed with. */
export const ASP_TRUST = { signer: ASP_KEY.address, windowSec: 900n }
export const METADATA = { nameWord: toWord(utf8("Synthetic Dollar")), symbolWord: toWord(utf8("SYD")), decimals: 6 }
/** The register message's leaf, and the first claim's; later claims take the following leaves. */
export const REGISTER_AT = 3n
const FIRST_CLAIM_AT = 10n

/** One deposit a claim spends: its pool fields and who claims it. */
export type Deposit = {
	recipient: AztecAddress
	label: bigint
	amount: bigint
	salt: bigint
	changePrecommitment: bigint
	nullifier: bigint
}

/** What a test changes in the world before the request is built from it. */
export type ClaimsChange = {
	/** The portal and chain the bridge messages come from; the deployment's by default. */
	sentFrom?: { portal: Hex; chainId: bigint }
	/** The portal the factory's `register` message names. */
	registeredPortal?: Hex
	/** The words the factory's `register` message names, and the request carries; the token stays the one `METADATA` derives. */
	registeredMetadata?: typeof METADATA
}

async function deposit(i: number): Promise<Deposit> {
	return {
		recipient: await AztecAddress.random(),
		label: 1000n + BigInt(i),
		amount: 25n + BigInt(i),
		salt: 0x5a17n + BigInt(i),
		changePrecommitment: 0xc0de0n + BigInt(i),
		nullifier: 0x0dd0n + BigInt(i),
	}
}

/** The registry's encoded constructor arguments, its admin, poster and intake fixed: then the ASP key and window. */
export const registryArgs = (signer: Fr, window: Fr): Fr[] => [new Fr(0xad0n), new Fr(0x9057n), new Fr(0x17a4en), signer, window]

/** The address `p` derives when its initializer `selector` took its arguments and it carries no immutables. */
export async function preimageAddress(selector: FunctionSelector, p: InstancePreimage): Promise<AztecAddress> {
	return computeContractAddressFromInstance({
		version: 2,
		salt: p.salt,
		deployer: p.deployer,
		originalContractClassId: p.contractClassId,
		initializationHash: await computeInitializationHashFromEncodedArgs(selector, p.constructorArgs),
		immutablesHash: Fr.ZERO,
		publicKeys: p.publicKeys,
	})
}

/** The enclave registry and its L2 recipient the hub holds and every request's core names. */
const TEE = { teeRegistry: "0x7e00000000000000000000000000000000000007", teeL2Recipient: `0x${"11".repeat(32)}` } as const

/**
 * The registry, the hub for `FACTORY` that names it and the token the hub derives for `ERC20`, at the addresses the
 * compiled classes give. The registry's class is no compiled one: the link check reads its arguments, not its class.
 */
export async function deployment(classes: Classes, tokenClass: Fr = TOKEN_CLASS, rollupVersion = 1n) {
	const aspRegistryPreimage: InstancePreimage = {
		salt: new Fr(0x5e6n),
		deployer: AztecAddress.fromFieldUnsafe(new Fr(0xad0n)),
		contractClassId: new Fr(0x5e6c1a55n),
		publicKeys: PublicKeys.default(),
		constructorArgs: registryArgs(Fr.fromHexString(ASP_TRUST.signer), new Fr(ASP_TRUST.windowSec)),
	}
	const registry = await preimageAddress(ASP_REGISTRY_CONSTRUCTOR, aspRegistryPreimage)
	const hubArgs = [
		tokenClass,
		Fr.fromHexString(FACTORY),
		registry.toField(),
		Fr.fromHexString(TEE.teeRegistry),
		Fr.fromHexString(TEE.teeL2Recipient),
	]
	const hub = await hubInstance(classes.hub, {
		tokenClassId: tokenClass.toString(),
		factory: FACTORY,
		registry: registry.toString(),
		...TEE,
	})
	const hubPreimage: InstancePreimage = {
		salt: hub.salt,
		deployer: hub.deployer,
		contractClassId: hub.originalContractClassId,
		publicKeys: hub.publicKeys,
		constructorArgs: hubArgs,
	}
	const token = await hubTokenInstance(hubTokenConstructor(classes.token), {
		hub: hub.address,
		erc20: ERC20,
		words: METADATA,
		tokenClassId: tokenClass.toString(),
		registry,
	})
	const core: LinkCore = {
		chainId: 31337n,
		rollupVersion,
		...TEE,
		hub: hub.address.toString() as Hex,
		token: token.address.toString() as Hex,
		portal: PORTAL,
	}
	return { core, hubArgs, hubPreimage, aspRegistryPreimage }
}

/** The factory's `register` message for `ERC20`, naming `portal` and `m`. */
export async function registerMessage(core: LinkCore, portal: Hex, m: typeof METADATA): Promise<Fr> {
	const content = Fr.fromHexString(await registerContentHash(ERC20, portal, m.nameWord, m.symbolWord, m.decimals))
	return new L1ToL2Message(
		new L1Actor(EthAddress.fromString(FACTORY), Number(core.chainId)),
		new L2Actor(AztecAddress.fromStringUnsafe(core.hub), Number(core.rollupVersion)),
		content,
		await registerSecretHash(),
		new Fr(REGISTER_AT),
	).hash()
}

/** Each deposit's bridge message, through the client's own key derivation, at the leaf after the one before. */
function bridgeKeys(core: LinkCore, deposits: readonly Deposit[], from: { portal: Hex; chainId: bigint }): Promise<Fr[]> {
	const endpoints = { portal: from.portal, chainId: Number(from.chainId), hub: core.hub, rollupVersion: core.rollupVersion }
	return Promise.all(
		deposits.map(async (d, i) => {
			const secretHash = await computeSecretHash(deriveTokenClaimSecret(new Fr(d.salt), d.recipient))
			const pool = { nullifier: d.nullifier, changeCommitment: changeCommitment(d.changePrecommitment, d.label), amount: d.amount }
			const leafIndex = FIRST_CLAIM_AT + BigInt(i)
			return Fr.fromHexString(await bridgeMessageKey(endpoints, { ...pool, leafIndex }, secretHash.toBigInt()))
		}),
	)
}

/** An anchor whose L1→L2 tree holds `leaves`, and each leaf's witness in it. */
async function anchorOver(leaves: ReadonlyMap<bigint, Fr>) {
	const tree = await sparseTree(L1_TO_L2_MSG_TREE_HEIGHT, leaves)
	const next = Math.max(...[...leaves.keys()].map(Number)) + 1
	const anchor = BlockHeader.empty({
		globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(5) }),
		state: new StateReference(new AppendOnlyTreeSnapshot(tree.root, TreeLeafIndex(next)), PartialStateReference.empty()),
	})
	return { anchor, witness: (at: bigint) => new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, at, tree.path(at) as never) }
}

/**
 * A deployment whose factory registered `ERC20`, and an anchor whose L1→L2 tree holds that registration and one bridge
 * message for each deposit. `request` claims them all, minting each to its recipient.
 */
export async function claimsWorld(classes: Classes, deposits: Deposit[] | number = 1, change: ClaimsChange = {}) {
	const made = typeof deposits === "number" ? await Promise.all(Array.from({ length: deposits }, (_, i) => deposit(i))) : deposits
	const { core, hubArgs, hubPreimage, aspRegistryPreimage } = await deployment(classes)
	const metadata = change.registeredMetadata ?? METADATA
	const register = await registerMessage(core, change.registeredPortal ?? PORTAL, metadata)
	const keys = await bridgeKeys(core, made, change.sentFrom ?? { portal: PORTAL, chainId: core.chainId })
	const { anchor, witness } = await anchorOver(
		new Map([[REGISTER_AT, register], ...keys.map((k, i) => [FIRST_CLAIM_AT + BigInt(i), k] as [bigint, Fr])]),
	)
	const claims: ClaimInput[] = made.map((d, i) => ({
		salt: new Fr(d.salt),
		recipient: d.recipient,
		label: new Fr(d.label),
		changePrecommitment: new Fr(d.changePrecommitment),
		nullifier: new Fr(d.nullifier),
		amount: d.amount,
		message: witness(FIRST_CLAIM_AT + BigInt(i)),
	}))
	const outputs: CreatedNote[] = made.map((d, i) => ({
		owner: d.recipient,
		label: new Fr(d.label),
		value: d.amount,
		randomness: new Fr(0xa11ce0n + BigInt(i)),
	}))
	const request: ValidityRequestV1 = {
		core,
		proof: { erc20: ERC20, metadata, register: witness(REGISTER_AT), hubPreimage, aspRegistryPreimage },
		anchor,
		kind: "claims",
		spends: [],
		claims,
		outputs,
		exits: [],
	}
	return { core, deposits: made, keys, register, anchor, request, hubArgs }
}

export type ClaimsWorld = Awaited<ReturnType<typeof claimsWorld>>

/** What the client expects the S1 for `w.request` to list, from the client's own derivations. */
export async function expectedLists(w: ClaimsWorld) {
	const hub = AztecAddress.fromStringUnsafe(w.core.hub)
	const token = AztecAddress.fromStringUnsafe(w.core.token)
	const requiredNullifiers = await Promise.all(
		w.deposits.map(async (d, i) => {
			const inner = await claimNullifier(w.core.hub, w.keys[i]!.toString() as Hex, d.salt, d.recipient.toString())
			return new Fr(await siloedNullifier({ contract: hub, nullifier: inner.nullifier.toBigInt() })).toString()
		}),
	)
	const siloedNoteHashes = await Promise.all(
		w.request.outputs.map(async (o) => {
			const noteHash = await labelledNoteHash({
				owner: o.owner,
				label: o.label.toBigInt(),
				randomness: o.randomness.toBigInt(),
				storageSlot: 10n,
				value: o.value,
			})
			return new Fr(await siloedNoteHash({ contract: token, noteHash })).toString()
		}),
	)
	return { requiredNullifiers, siloedNoteHashes }
}

/** The whole body the client expects signed for `w.request`: its link and anchor, `expectedLists`, and no exits. */
export async function expectedBody(w: ClaimsWorld) {
	return {
		kind: "claims",
		linkHash: linkHashV1(w.core),
		anchorBlockHash: (await w.anchor.hash()).toString(),
		...(await expectedLists(w)),
		exitMessageHashes: [],
	}
}

/**
 * `w.request` with one of each part a claims request refuses: two spends, one under each anchor relation, an exit and a
 * signed ASP record. The spends' creation witnesses are a settle world's and do not fold to `w.request`'s anchor: every
 * part parses, and no check reads one yet.
 */
export async function withEveryPart(w: ClaimsWorld): Promise<ValidityRequestV1> {
	const { request: settled } = await settleWorld(SYNTHETIC_CORE)
	const label = w.request.claims[0]!.label
	const spend = async (anchorRelation: SpentNote["creation"]["tx"]["anchorRelation"], randomness: bigint): Promise<SpentNote> => ({
		owner: await CompleteAddress.random(),
		label,
		value: 5n,
		randomness: new Fr(randomness),
		binder: { kind: "masterNhk", nhkM: new GrumpkinScalar(0x6b3n) },
		creation: { tx: { anchorRelation, txEffectsHints: settled.tx.txEffectsHints }, reg: settled.reg, s1Anchor: settled.anchor },
	})
	const ancestor = { kind: "txBlockIsAncestorOfAnchor" as const, archiveMembershipWitness: settled.tx.archiveMembershipWitness }
	const spends = [await spend({ kind: "txBlockIsAnchor" }, 0x5e7n), await spend(ancestor, 0x5e8n)]
	const record = { sequence: 1n, poolRoot: 2n, birthRoot: 3n, l1Block: 4n, rootTime: 5n, root: 6n, priorRoot: 7n }
	const binding = { chainId: w.core.chainId, rollupVersion: w.core.rollupVersion, registry: w.core.hub }
	const signature = ASP_KEY.sign(aspRecordDigestV1(binding, record, 8n))
	return {
		...w.request,
		spends,
		exits: [{ kind: "ragequit", payee: "0x00000000000000000000000000000000000000ee", parts: [{ label, amount: 1n }] }],
		asp: { liveness: { record, signedAt: 8n, signature }, members: [{ label, path: { index: 0, depth: 1, siblings: [new Fr(9n)] } }] },
	}
}
