import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { FunctionSelector } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import {
	type ContractInstanceWithAddress,
	computeContractAddressFromInstance,
	computeInitializationHashFromEncodedArgs,
} from "@aztec-labs/stdlib/contract"
import type { AztecNode } from "@aztec-labs/stdlib/interfaces/client"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import type { InstancePreimage, LinkProof, ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { type Registration, type RegistryClient, readRegistration } from "../../factory-registry"
import type { StackManifest } from "../../stack-manifest"
import { fail } from "./errors"
import { isField, isLeafIndex, WORD } from "./ranges"

/**
 * `TokenBridgeHub`'s `constructor(ContractClassId, EthAddress, AztecAddress, EthAddress, AztecAddress)`; a test pins it
 * to the artifact.
 */
export const HUB_CONSTRUCTOR = FunctionSelector.fromString("0xb79b34bd")
/**
 * `AspRootRegistry`'s `constructor(AztecAddress, AztecAddress, AztecAddress, EthAddress, u32)`; a test pins it to the
 * artifact.
 */
export const ASP_REGISTRY_CONSTRUCTOR = FunctionSelector.fromString("0xdfc0df0d")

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
 * The hub's constructor arguments as `HUB_CONSTRUCTOR` takes them, which the hub's initialization hash commits to: a
 * checked hub's TEE registry and L2 recipient are the link's, an unchecked hub's are zero.
 */
export function hubConstructorArgs(
	tokenClassId: Fr,
	factory: string,
	registry: AztecAddress,
	tee: { teeRegistry: string; teeL2Recipient: string },
): Fr[] {
	return [tokenClassId, new Fr(BigInt(factory)), registry.toField(), new Fr(BigInt(tee.teeRegistry)), new Fr(BigInt(tee.teeL2Recipient))]
}

/** What the registry's constructor took, as a deploy records it once the registry takes the ASP key and window. */
export type AspRegistryArgs = { admin: string; poster: string; birthIntake: string; aspSigner: string; aspWindowSec: number }

/** `r` encoded as `ASP_REGISTRY_CONSTRUCTOR` takes it, which the registry's initialization hash commits to. */
export function aspRegistryArgs(r: AspRegistryArgs): Fr[] {
	const roles = [r.admin, r.poster, r.birthIntake].map((a) => AztecAddress.fromStringUnsafe(a).toField())
	return [...roles, new Fr(BigInt(r.aspSigner)), new Fr(r.aspWindowSec)]
}

/**
 * The link of every validity request on `c.manifest`'s deployment. `core` is the manifest's, with the pinned enclave
 * registry and its Aztec recipient. The factory's registration of the pool's asset, read on L1, gives the token's
 * words and the register message. The hub's preimage takes the token's class from the node's token instance and the
 * factory, ASP registry and TEE pin from the manifest; the ASP registry's takes the constructor arguments the manifest recorded
 * at deploy (`registryArgs`), never its current roles. A record without the ASP key and window is incomplete: it is
 * from before the registry took them, and the policy binds no registry without them. Each preimage is checked against
 * the node's instance, which must derive its own address, so a wrong argument fails here, not in the enclave.
 * @throws ValidityRequestError `MANIFEST_INCOMPLETE`, `NOT_REGISTERED`, `INSTANCE_NOT_FOUND`, `INSTANCE_MISMATCH`,
 *   `NODE_INCONSISTENT`; a failed L1 or node read throws as the reader or node does
 */
export async function validityLinkOf(c: ValidityLinkContext): Promise<ValidityLink> {
	const b = c.manifest.bridge
	const r = b?.registryArgs
	if (!b?.teeRegistry || !b.teeL2Recipient || !r?.aspSigner || r.aspWindowSec === undefined) return fail("MANIFEST_INCOMPLETE")
	const registration = (await readRegistration(c.reader, b.factory, c.manifest.pool.asset)) ?? fail("NOT_REGISTERED")
	const [hub, token, registry] = [b.hub, b.token, b.registry].map((a) => AztecAddress.fromStringUnsafe(a)) as [
		AztecAddress,
		AztecAddress,
		AztecAddress,
	]
	const tokenClassId = (await instanceAt(c, token)).originalContractClassId
	// A hub deployed without this pin's pair is not this link's, and its preimage fails.
	const hubArgs = hubConstructorArgs(tokenClassId, b.factory, registry, { teeRegistry: b.teeRegistry, teeL2Recipient: b.teeL2Recipient })
	const hubPreimage = await preimageOf(await instanceAt(c, hub), HUB_CONSTRUCTOR, hubArgs)
	const registryArgs = aspRegistryArgs({ ...r, aspSigner: r.aspSigner, aspWindowSec: r.aspWindowSec })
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

/** `v` when it is a primitive of `type`; anything else, an object standing in for one included, is refused. */
const primitive = <T>(v: T, type: "bigint" | "number" | "string"): T => (typeof v === type ? v : fail("INPUT_INVALID"))

/** `v` when it is a primitive bigint `within` takes. */
const bigintIn = (v: unknown, within: (v: bigint) => boolean): bigint => (typeof v === "bigint" && within(v) ? v : fail("INPUT_INVALID"))

/** `f`'s value in a fresh field. */
const fieldOf = (f: Fr): Fr => new Fr(bigintIn(f.toBigInt(), isField))

/** `k` parsed from a copy of its bytes: `fromBuffer` also takes a reader, which could hand back the caller's own key objects. */
const keysOf = (k: PublicKeys): PublicKeys => {
	const bytes: unknown = k.toBuffer()
	return Buffer.isBuffer(bytes) ? PublicKeys.fromBuffer(Buffer.from(bytes)) : fail("INPUT_INVALID")
}

const copyPreimage = (p: InstancePreimage): InstancePreimage => ({
	salt: fieldOf(p.salt),
	deployer: AztecAddress.fromBigIntUnsafe(bigintIn(p.deployer.toBigInt(), isField)),
	contractClassId: fieldOf(p.contractClassId),
	publicKeys: keysOf(p.publicKeys),
	constructorArgs: Array.from(p.constructorArgs, fieldOf),
})

/**
 * `l` read once into fresh values: each word of `core` and the metadata a primitive, each field and address a new one,
 * so nothing of the caller's is kept and no later read of `l` can change or act on what a builder returns.
 * @throws ValidityRequestError a fresh `INPUT_INVALID`, naming no value, when a word is not a primitive of its type, a
 *   field or address is out of range, the index is not a leaf of the L1→L2 tree, or reading `l` throws
 */
export function copyOf(l: ValidityLink): ValidityLink {
	try {
		const { core: c, proof: p } = l
		const { metadata: m } = p
		return {
			core: {
				chainId: primitive(c.chainId, "bigint"),
				rollupVersion: primitive(c.rollupVersion, "bigint"),
				teeRegistry: primitive(c.teeRegistry, "string"),
				teeL2Recipient: primitive(c.teeL2Recipient, "string"),
				hub: primitive(c.hub, "string"),
				token: primitive(c.token, "string"),
				portal: primitive(c.portal, "string"),
			},
			proof: {
				erc20: primitive(p.erc20, "string"),
				metadata: {
					nameWord: primitive(m.nameWord, "string"),
					symbolWord: primitive(m.symbolWord, "string"),
					decimals: primitive(m.decimals, "number"),
				},
				hubPreimage: copyPreimage(p.hubPreimage),
				aspRegistryPreimage: copyPreimage(p.aspRegistryPreimage),
			},
			registerKey: fieldOf(l.registerKey),
			registerIndex: bigintIn(l.registerIndex, isLeafIndex),
		}
	} catch {
		return fail("INPUT_INVALID")
	}
}
