/**
 * The client's half of S1: the validity request a wallet seals to the enclave, built from the chains and the claims
 * it sends, and the signed S1 published in the same transaction (the token's capsule and an `emit_validity` call).
 */
import { L1_TO_L2_MSG_TREE_HEIGHT, MAX_PRIVATE_LOGS_PER_CALL } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { FunctionSelector } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import {
	type ContractInstanceWithAddress,
	computeContractAddressFromInstance,
	computeInitializationHashFromEncodedArgs,
} from "@aztec-labs/stdlib/contract"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { BlockHeader, Capsule, type ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { encodeValidityPayloadV1, VALIDITY_FIELDS_PER_LOG } from "@pp/bridge-spec/aztec/da"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import { publicInput } from "@pp/tee-policy/constrained"
import { verifyL1ToL2MessageMembership } from "@pp/tee-policy/membership"
import type { InstancePreimage, L1ToL2Witness, LinkProof, SignedValidityV1, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { s1Signer } from "@pp/tee-policy/s1"
import { type Address, type Hex, parseAbi, type PublicClient } from "viem"
import { labelledTokenArtifact } from "../artifacts"
import { type Registration, type RegistryClient, readRegistration } from "../factory-registry"
import { outputRandomness } from "../output-seed"
import type { StackManifest } from "../stack-manifest"
import type { ClaimDraft } from "./claim"
import { callPayload } from "./payload"

const VALIDITY_REQUEST_FAILURES = [
	/** The manifest names no bridge, pins no enclave (`teeRegistry`, `teeL2Recipient`), or records no `registryArgs`. */
	"MANIFEST_INCOMPLETE",
	/** The claims are empty, the seed is zero, or a draft's field is out of its range; the error names none of them. */
	"INPUT_INVALID",
	/** The factory holds no registration of the pool's asset: no hub took the asset yet. */
	"NOT_REGISTERED",
	/** The node has no instance at the hub, the token or the ASP registry. */
	"INSTANCE_NOT_FOUND",
	/** An instance was not initialized with the arguments the deployment names, or carries immutables. */
	"INSTANCE_MISMATCH",
	/** The factory's register message or a claim's message is not in the anchor's L1→L2 tree. */
	"MESSAGE_NOT_IN_ANCHOR",
	/** The signed S1's signature recovers no key, or another key than the one it names. */
	"S1_INVALID",
	/** The enclave registry holds no registration message for the key that signed the S1. */
	"SIGNER_UNREGISTERED",
	/**
	 * The node or the L1 RPC answered what no chain holds: an instance that does not derive its address, a witness at
	 * another leaf or one that folds to another root, a leaf index outside the L1→L2 tree.
	 */
	"NODE_INCONSISTENT",
] as const

export type ValidityRequestFailure = (typeof VALIDITY_REQUEST_FAILURES)[number]

/** Why a validity request could not be built, or a signed S1 published, from what the chains hold. */
export class ValidityRequestError extends Error {
	constructor(readonly code: ValidityRequestFailure) {
		super(`validity request: ${code}`)
		this.name = "ValidityRequestError"
	}
}

const fail = (code: ValidityRequestFailure): never => {
	throw new ValidityRequestError(code)
}

/** `TokenBridgeHub`'s `constructor(ContractClassId, EthAddress, AztecAddress)`; a test pins it to the artifact. */
export const HUB_CONSTRUCTOR = FunctionSelector.fromString("0x88522613")
/** `AspRootRegistry`'s `constructor(AztecAddress, AztecAddress, AztecAddress)`; a test pins it to the artifact. */
export const ASP_REGISTRY_CONSTRUCTOR = FunctionSelector.fromString("0x88522613")

/**
 * Every part of a validity request's link that does not depend on its anchor: `core`, and `proof` but the register
 * message's witness, which `claimsValidityRequest` takes at the anchor from `registerKey` and `registerIndex`.
 */
export type ValidityLink = Pick<ValidityRequestV1, "core"> & {
	proof: Omit<LinkProof, "register">
	registerKey: Fr
	registerIndex: bigint
}

type Bridge = NonNullable<StackManifest["bridge"]>

/** What the link reads of a manifest; a `StackManifest` is one. */
export type ValidityManifest = Pick<StackManifest, "chainId"> & {
	pool: Pick<StackManifest["pool"], "asset">
	bridge?: Pick<Bridge, "factory" | "portal" | "hub" | "token" | "registry" | "registryArgs" | "teeRegistry" | "teeL2Recipient">
}

export type ValidityLinkContext = {
	/** The deployment; its TEE pin must be one `readTeePin` accepted, since `core` takes the pin's values unread. */
	manifest: ValidityManifest
	/** The rollup's version, as the node reports it (`rollupEndpointsOf`). */
	rollupVersion: bigint
	reader: RegistryClient
	node: Pick<AztecNode, "getContract">
}

/** The node's instance at `address`, once it derives that address. */
async function instanceAt(c: ValidityLinkContext, address: AztecAddress): Promise<ContractInstanceWithAddress> {
	const instance = (await c.node.getContract(address)) ?? fail("INSTANCE_NOT_FOUND")
	if (!(await computeContractAddressFromInstance(instance)).equals(address)) fail("NODE_INCONSISTENT")
	return instance
}

/**
 * `instance`'s preimage, once it was initialized by `selector` over `args` with no immutables, as the policy derives
 * every address of the link.
 */
async function preimageOf(instance: ContractInstanceWithAddress, selector: FunctionSelector, args: Fr[]): Promise<InstancePreimage> {
	const initializationHash = await computeInitializationHashFromEncodedArgs(selector, args)
	if (!instance.initializationHash.equals(initializationHash) || !instance.immutablesHash.isZero()) fail("INSTANCE_MISMATCH")
	return {
		salt: instance.salt,
		deployer: instance.deployer,
		contractClassId: instance.originalContractClassId,
		publicKeys: instance.publicKeys,
		constructorArgs: args,
	}
}

/**
 * The link of every validity request on `c.manifest`'s deployment. `core` is the manifest's, with the pinned enclave
 * registry and its Aztec recipient. The factory's registration of the pool's asset, read on L1, gives the token's
 * words and the register message. The hub's preimage takes the token's class from the node's token instance and the
 * factory and ASP registry from the manifest; the ASP registry's takes the constructor arguments the manifest recorded
 * at deploy (`registryArgs`), never its current roles. Each preimage is checked against the node's instance, which
 * must derive its own address, so a wrong argument fails here, not in the enclave.
 * @throws ValidityRequestError `MANIFEST_INCOMPLETE`, `NOT_REGISTERED`, `INSTANCE_NOT_FOUND`, `INSTANCE_MISMATCH`,
 *   `NODE_INCONSISTENT`; a failed L1 or node read throws as the reader or node does
 */
export async function validityLinkOf(c: ValidityLinkContext): Promise<ValidityLink> {
	const b = c.manifest.bridge
	if (!b?.teeRegistry || !b.teeL2Recipient || !b.registryArgs) return fail("MANIFEST_INCOMPLETE")
	const r = b.registryArgs
	const registration = (await readRegistration(c.reader, b.factory, c.manifest.pool.asset)) ?? fail("NOT_REGISTERED")
	const [hub, token, registry] = [b.hub, b.token, b.registry].map((a) => AztecAddress.fromStringUnsafe(a)) as [
		AztecAddress,
		AztecAddress,
		AztecAddress,
	]
	const tokenClassId = (await instanceAt(c, token)).originalContractClassId
	const hubArgs = [tokenClassId, new Fr(BigInt(b.factory)), registry.toField()]
	const hubPreimage = await preimageOf(await instanceAt(c, hub), HUB_CONSTRUCTOR, hubArgs)
	const registryArgs = [r.admin, r.poster, r.birthIntake].map((a) => AztecAddress.fromStringUnsafe(a).toField())
	const aspRegistryPreimage = await preimageOf(await instanceAt(c, registry), ASP_REGISTRY_CONSTRUCTOR, registryArgs)
	return {
		core: {
			chainId: BigInt(c.manifest.chainId),
			rollupVersion: c.rollupVersion,
			teeRegistry: b.teeRegistry,
			teeL2Recipient: b.teeL2Recipient,
			hub: b.hub,
			token: b.token,
			portal: b.portal,
		},
		proof: {
			erc20: c.manifest.pool.asset,
			metadata: { nameWord: registration.nameWord, symbolWord: registration.symbolWord, decimals: registration.decimals },
			hubPreimage,
			aspRegistryPreimage,
		},
		...registerOf(registration),
	}
}

/** The factory's register message and its leaf, once both are values the L1→L2 tree can hold. */
function registerOf(r: Registration): Pick<ValidityLink, "registerKey" | "registerIndex"> {
	const key = WORD.test(r.registerKey) && isField(BigInt(r.registerKey))
	if (!key || typeof r.registerIndex !== "bigint" || !isLeafIndex(r.registerIndex)) return fail("NODE_INCONSISTENT")
	return { registerKey: Fr.fromHexString(r.registerKey), registerIndex: r.registerIndex }
}

export type WitnessNode = Pick<AztecNode, "getL1ToL2MessageMembershipWitness">

const copyPreimage = (p: InstancePreimage): InstancePreimage => ({
	...p,
	publicKeys: PublicKeys.fromBuffer(p.publicKeys.toBuffer()),
	constructorArgs: [...p.constructorArgs],
})

/** `l` with every object and list of its own copied, public keys included; fields and addresses are values. */
const copyOf = (l: ValidityLink): ValidityLink => ({
	core: { ...l.core },
	proof: {
		erc20: l.proof.erc20,
		metadata: { ...l.proof.metadata },
		hubPreimage: copyPreimage(l.proof.hubPreimage),
		aspRegistryPreimage: copyPreimage(l.proof.aspRegistryPreimage),
	},
	registerKey: l.registerKey,
	registerIndex: l.registerIndex,
})

const isField = (v: bigint) => v >= 0n && v < Fr.MODULUS
const WORD = /^0x[0-9a-fA-F]{64}$/
const AMOUNT_LIMIT = 1n << 128n
/** One past the last leaf of the L1→L2 message tree. */
const LEAF_INDEX_LIMIT = 1n << BigInt(L1_TO_L2_MSG_TREE_HEIGHT)
const isLeafIndex = (i: bigint) => i >= 0n && i < LEAF_INDEX_LIMIT

/** Whether every field of `d` converts without an error, which would carry its value, the claim salt among them. */
const draftInRange = (d: ClaimDraft): boolean =>
	[d.claimSalt, d.label, d.changePrecommitment, d.nullifier].every(isField) &&
	d.label !== 0n &&
	d.amount > 0n &&
	d.amount < AMOUNT_LIMIT &&
	isLeafIndex(d.leafIndex) &&
	/^0x[0-9a-fA-F]{64}$/.test(d.messageKey) &&
	isField(BigInt(d.messageKey))

/** `key`'s leaf in `anchor`'s L1→L2 tree, at `index` and folding to the anchor's root. */
async function witnessAt(node: WitnessNode, anchor: BlockHeader, key: Fr, index: bigint): Promise<L1ToL2Witness> {
	const found = (await node.getL1ToL2MessageMembershipWitness({ hash: await anchor.hash() }, key)) ?? fail("MESSAGE_NOT_IN_ANCHOR")
	if (found[0] !== index) fail("NODE_INCONSISTENT")
	const witness = MembershipWitness.fromSiblingPath(index, found[1])
	const root = publicInput(anchor.state.l1ToL2MessageTree.root, "the anchor the client simulated its transaction at")
	await verifyL1ToL2MessageMembership(key, witness, root).catch(() => fail("NODE_INCONSISTENT"))
	return witness
}

/**
 * The request for the S1 of a transaction whose only effects are `claims`, sent by `o.recipient` under the output
 * seed `o.seed`: claim `i` mints the transaction's output `i`, with `outputRandomness(o.seed, i)`. The transaction
 * must carry exactly that seed (`withOneOutputSeed`) and these claims in this order, or the S1 lists other notes.
 *
 * The anchor rule: `o.anchor` is a block header the node holds, in whose L1→L2 tree the register message and each
 * claim's message must be; the policy reads nothing else of it. Readers then prove it again:
 * - a settle of the transaction's exits names a proven archive, which must hold the anchor's header;
 * - a later spend of its notes proves the header in the spend anchor's `lastArchive`, so the S1's anchor must be a
 *   block strictly before the spend's anchor.
 *
 * The token does not check that the transaction's own anchor descends from `o.anchor`. So take the header the
 * transaction's simulation used, just before it is sent: if that block left the chain before the wallet proves, and
 * the transaction landed on the new branch, its notes could never be spent under the policy.
 * @throws ValidityRequestError `INPUT_INVALID` before any read; `MESSAGE_NOT_IN_ANCHOR`, `NODE_INCONSISTENT`; a failed
 *   node read throws as the node does
 */
export async function claimsValidityRequest(
	node: WitnessNode,
	link: ValidityLink,
	claims: readonly ClaimDraft[],
	o: { recipient: AztecAddress; seed: Fr; anchor: BlockHeader },
): Promise<ValidityRequestV1> {
	// Everything is checked and converted before the first read, so what was checked is what the request carries,
	// whatever the caller changes while a read is pending.
	const { recipient, seed } = o
	const anchor = BlockHeader.fromBuffer(o.anchor.toBuffer())
	const { core, proof, registerKey, registerIndex } = copyOf(link)
	if (claims.length === 0 || seed.isZero() || !claims.every(draftInRange)) return fail("INPUT_INVALID")
	const converted = claims.map((c) => ({
		salt: new Fr(c.claimSalt),
		recipient,
		label: new Fr(c.label),
		changePrecommitment: new Fr(c.changePrecommitment),
		nullifier: new Fr(c.nullifier),
		amount: c.amount,
		key: Fr.fromHexString(c.messageKey),
		leafIndex: c.leafIndex,
	}))
	const register = await witnessAt(node, anchor, registerKey, registerIndex)
	const inputs = await Promise.all(
		converted.map(async ({ key, leafIndex, ...c }) => ({ ...c, message: await witnessAt(node, anchor, key, leafIndex) })),
	)
	const outputs = await Promise.all(
		converted.map(async (c, i) => ({ owner: recipient, label: c.label, value: c.amount, randomness: await outputRandomness(seed, i) })),
	)
	return {
		core,
		proof: { ...proof, register },
		anchor,
		kind: "claims",
		spends: [],
		claims: inputs,
		outputs,
		exits: [],
	}
}

const isString = (v: unknown): v is string => typeof v === "string"
const isStrings = (v: unknown): v is Hex[] => Array.isArray(v) && v.every(isString)

/**
 * A copy of `signed`'s wire fields, lists included, and the key its signature recovers to by the portal's rule, once that is the key
 * it names; `undefined` for any other shape, a body or signer the validity payload does not encode, or another key. The copy is what
 * the caller gets back, whatever it changes during a later read.
 */
function checkedS1(signed: SignedValidityV1): { s: SignedValidityV1; signer: Address } | undefined {
	try {
		const { requiredNullifiers: r, siloedNoteHashes: n, exitMessageHashes: e, signer: named, signature } = signed
		const { linkHash, anchorBlockHash } = signed
		if (![r, n, e].every(isStrings) || ![named, signature, linkHash, anchorBlockHash].every(isString)) return undefined
		const lists = { requiredNullifiers: [...r], siloedNoteHashes: [...n], exitMessageHashes: [...e] }
		const s: SignedValidityV1 = { linkHash, anchorBlockHash, ...lists, signer: named, signature }
		// The transaction publishes what the payload encodes, so a body it refuses is refused here, by the same rule.
		encodeValidityPayloadV1({ ...s, registrationLeafIndex: 0n })
		const signer = s1Signer({ ...s, registrationLeafIndex: 0n })?.address
		return signer && signer.toLowerCase() === named.toLowerCase() ? { s, signer: signer as Address } : undefined
	} catch {
		return undefined
	}
}

const REGISTRY_READS = parseAbi(["function $registrationMessages(address) view returns (bytes32 key, uint256 index)"])

/**
 * `signed` as the transaction publishes it: with its signer's registration leaf on `teeRegistry`, read on L1.
 * The signer is the key the signature recovers by the portal's rule, and must be the one `signed` names.
 * @throws ValidityRequestError `S1_INVALID` for a body or signature out of the wire format's ranges as well;
 *   `SIGNER_UNREGISTERED`; `NODE_INCONSISTENT` for a leaf index outside the L1→L2 tree (negative, or at or past
 *   2^L1_TO_L2_MSG_TREE_HEIGHT); a failed L1 read throws as the reader does
 */
export async function publishedS1(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	signed: SignedValidityV1,
): Promise<ValidityV1> {
	const { s, signer } = checkedS1(signed) ?? fail("S1_INVALID")
	const [key, index] = await reader.readContract({
		address: teeRegistry,
		abi: REGISTRY_READS,
		functionName: "$registrationMessages",
		args: [signer],
	})
	if (BigInt(key) === 0n) fail("SIGNER_UNREGISTERED")
	if (!isLeafIndex(index)) fail("NODE_INCONSISTENT")
	return { ...s, registrationLeafIndex: index }
}

/** `VALIDITY_PAYLOAD_CAPSULE` of `labelled_token/src/validity.nr`. */
export const VALIDITY_PAYLOAD_SLOT: Fr = sha256ToField([Buffer.from("PP_LABELLED_TOKEN::VALIDITY_PAYLOAD")])

/** `MAX_VALIDITY_PAYLOAD` of `pp_hash/src/validity_da.nr`: the capsule's `BoundedVec` holds this many fields. */
const MAX_VALIDITY_PAYLOAD = (MAX_PRIVATE_LOGS_PER_CALL - 1) * VALIDITY_FIELDS_PER_LOG

/**
 * The capsule `emit_validity` reads `s1` from: the payload's fields, zero-padded to the `BoundedVec`'s bound, then
 * its length.
 * @throws when `s1` encodes to more fields than the capsule holds
 */
export function validityCapsule(token: AztecAddress, s1: ValidityV1): Capsule {
	const payload = encodeValidityPayloadV1(s1)
	if (payload.length > MAX_VALIDITY_PAYLOAD)
		throw new Error(`an S1 of ${payload.length} fields outgrows the capsule's ${MAX_VALIDITY_PAYLOAD}`)
	const storage = [...payload, ...Array<bigint>(MAX_VALIDITY_PAYLOAD - payload.length).fill(0n)]
	return new Capsule(
		token,
		VALIDITY_PAYLOAD_SLOT,
		[...storage, BigInt(payload.length)].map((f) => new Fr(f)),
	)
}

/**
 * `payload` with `s1` published: its capsule, and an `emit_validity` call after the payload's own calls. Readers take
 * one S1 per transaction under the token's tag, so a payload publishes at most one.
 * @throws as `validityCapsule`
 */
export async function withS1(payload: ExecutionPayload, token: AztecAddress, s1: ValidityV1): Promise<ExecutionPayload> {
	const emit = await callPayload(labelledTokenArtifact, token, "emit_validity", [], [validityCapsule(token, s1)])
	return mergeExecutionPayloads([payload, emit])
}
