/**
 * The client's half of S1: the validity request a wallet seals to the enclave, built from the chains and the claims
 * it sends, and the signed S1 published in the same transaction (the token's capsule and an `emit_validity` call).
 */
import { MAX_PRIVATE_LOGS_PER_CALL } from "@aztec-labs/constants"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { sha256ToField } from "@aztec-labs/foundation/crypto/sha256"
import { MembershipWitness } from "@aztec-labs/foundation/trees"
import { FunctionSelector } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeContractAddressFromInstance, computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { type BlockHeader, Capsule, type ExecutionPayload, mergeExecutionPayloads } from "@aztec-labs/stdlib/tx"
import { encodeValidityPayloadV1, VALIDITY_FIELDS_PER_LOG } from "@pp/bridge-spec/aztec/da"
import type { ValidityV1 } from "@pp/bridge-spec/aztec/validity"
import { publicInput } from "@pp/tee-policy/constrained"
import { verifyL1ToL2MessageMembership } from "@pp/tee-policy/membership"
import type { InstancePreimage, L1ToL2Witness, LinkProof, SignedValidityV1, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { s1Signer } from "@pp/tee-policy/s1"
import { type Address, parseAbi, type PublicClient } from "viem"
import { labelledTokenArtifact } from "../artifacts"
import { type RegistryClient, readRegistration } from "../factory-registry"
import { outputRandomness } from "../output-seed"
import type { StackManifest } from "../stack-manifest"
import type { ClaimDraft } from "./claim"
import { callPayload } from "./payload"

const VALIDITY_REQUEST_FAILURES = [
	/** The manifest pins no enclave (`teeRegistry`, `teeL2Recipient`) or names no ASP registry's poster and intake (`bot`). */
	"MANIFEST_INCOMPLETE",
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
	/** The node's answers contradict each other: an instance that does not derive its address, a witness at another leaf or one that folds to another root. */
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

export type ValidityLinkContext = {
	/** The deployment; its TEE pin must be one `readTeePin` accepted, since `core` takes the pin's values unread. */
	manifest: StackManifest
	/** The rollup's version, as the node reports it (`rollupEndpointsOf`). */
	rollupVersion: bigint
	reader: RegistryClient
	node: Pick<AztecNode, "getContract">
}

/**
 * The preimage of the instance at `address`, once the node's instance derives that address and was initialized by
 * `selector` over `args` with no immutables, as the policy derives every address of the link.
 */
async function preimageAt(
	c: ValidityLinkContext,
	address: AztecAddress,
	selector: FunctionSelector,
	args: Fr[],
): Promise<InstancePreimage> {
	const instance = (await c.node.getContract(address)) ?? fail("INSTANCE_NOT_FOUND")
	if (!(await computeContractAddressFromInstance(instance)).equals(address)) fail("NODE_INCONSISTENT")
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
 * factory and ASP registry from the manifest; the ASP registry's takes its deployer as admin, and the bot's poster and
 * intake. Each preimage is checked against the node's instance, so a wrong argument fails here, not in the enclave.
 * @throws ValidityRequestError `MANIFEST_INCOMPLETE`, `NOT_REGISTERED`, `INSTANCE_NOT_FOUND`, `INSTANCE_MISMATCH`,
 *   `NODE_INCONSISTENT`; a failed L1 or node read throws as the reader or node does
 */
export async function validityLinkOf(c: ValidityLinkContext): Promise<ValidityLink> {
	const { bridge: b, bot } = c.manifest
	if (!b?.teeRegistry || !b.teeL2Recipient || !bot) return fail("MANIFEST_INCOMPLETE")
	const registration = (await readRegistration(c.reader, b.factory, c.manifest.pool.asset)) ?? fail("NOT_REGISTERED")
	const [hub, token, registry] = [b.hub, b.token, b.registry].map((a) => AztecAddress.fromStringUnsafe(a)) as [
		AztecAddress,
		AztecAddress,
		AztecAddress,
	]
	const tokenClassId = ((await c.node.getContract(token)) ?? fail("INSTANCE_NOT_FOUND")).originalContractClassId
	const hubPreimage = await preimageAt(c, hub, HUB_CONSTRUCTOR, [tokenClassId, new Fr(BigInt(b.factory)), registry.toField()])
	const admin = ((await c.node.getContract(registry)) ?? fail("INSTANCE_NOT_FOUND")).deployer
	const intake = [bot.poster, bot.birthIntake].map((a) => AztecAddress.fromStringUnsafe(a).toField())
	const aspRegistryPreimage = await preimageAt(c, registry, ASP_REGISTRY_CONSTRUCTOR, [admin.toField(), ...intake])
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
		registerKey: Fr.fromHexString(registration.registerKey),
		registerIndex: registration.registerIndex,
	}
}

export type WitnessNode = Pick<AztecNode, "getL1ToL2MessageMembershipWitness">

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
 * The anchor rule: `o.anchor` is a block header the node holds, normally the one the transaction is simulated at.
 * The policy reads only its L1→L2 root, in which the register message and each claim's message must be; nothing ties
 * it to the transaction's own anchor. It must be a block every reader can prove into a later proven archive: a settle
 * of the transaction's exits, and each later spend of its notes, prove the S1's anchor there.
 * @throws ValidityRequestError `MESSAGE_NOT_IN_ANCHOR`, `NODE_INCONSISTENT`; a failed node read throws as the node does
 */
export async function claimsValidityRequest(
	node: WitnessNode,
	link: ValidityLink,
	claims: readonly ClaimDraft[],
	o: { recipient: AztecAddress; seed: Fr; anchor: BlockHeader },
): Promise<ValidityRequestV1> {
	const register = await witnessAt(node, o.anchor, link.registerKey, link.registerIndex)
	const inputs = await Promise.all(
		claims.map(async (c) => ({
			salt: new Fr(c.claimSalt),
			recipient: o.recipient,
			label: new Fr(c.label),
			changePrecommitment: new Fr(c.changePrecommitment),
			nullifier: new Fr(c.nullifier),
			amount: c.amount,
			message: await witnessAt(node, o.anchor, Fr.fromHexString(c.messageKey), c.leafIndex),
		})),
	)
	const outputs = await Promise.all(
		claims.map(async (c, i) => ({
			owner: o.recipient,
			label: new Fr(c.label),
			value: c.amount,
			randomness: await outputRandomness(o.seed, i),
		})),
	)
	return {
		core: link.core,
		proof: { ...link.proof, register },
		anchor: o.anchor,
		kind: "claims",
		spends: [],
		claims: inputs,
		outputs,
		exits: [],
	}
}

const REGISTRY_READS = parseAbi(["function $registrationMessages(address) view returns (bytes32 key, uint256 index)"])

/**
 * `signed` as the transaction publishes it: with its signer's registration leaf on `teeRegistry`, read on L1.
 * The signer is the key the signature recovers by the portal's rule, and must be the one `signed` names.
 * @throws ValidityRequestError `S1_INVALID`, `SIGNER_UNREGISTERED`; a failed L1 read throws as the reader does
 */
export async function publishedS1(
	reader: Pick<PublicClient, "readContract">,
	teeRegistry: Address,
	signed: SignedValidityV1,
): Promise<ValidityV1> {
	const signer = s1Signer({ ...signed, registrationLeafIndex: 0n })?.address ?? fail("S1_INVALID")
	if (signer.toLowerCase() !== signed.signer.toLowerCase()) fail("S1_INVALID")
	const [key, index] = await reader.readContract({
		address: teeRegistry,
		abi: REGISTRY_READS,
		functionName: "$registrationMessages",
		args: [signer],
	})
	if (BigInt(key) === 0n) fail("SIGNER_UNREGISTERED")
	return { ...signed, registrationLeafIndex: index }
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
