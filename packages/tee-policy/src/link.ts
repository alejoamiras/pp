/**
 * The link check of a validity request: the hub, token and portal `core` names are one deployment of our classes, as
 * L1 made it. L1 authenticates `core.hub` (S2's `messageHash` names it as the exit's sender), so the hub's preimage
 * gives its constructor arguments; the factory among them sent the `register` message naming the ERC-20, its metadata
 * and `core.portal`; and the hub derives the token from that message, as `_bind` does. The hub's third argument names
 * the ASP registry, whose preimage gives the ASP key and window it was deployed with; its last two are the TEE registry
 * and L2 recipient a token's discovery reads from it, which must be `core`'s.
 */
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { EthAddress } from "@aztec-labs/foundation/eth-address"
import { FunctionSelector } from "@aztec-labs/stdlib/abi"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import { computeContractAddressFromInstance, computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import { PublicKeys } from "@aztec-labs/stdlib/keys"
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec-labs/stdlib/messaging"
import type { BlockHeader } from "@aztec-labs/stdlib/tx"
import { type LinkCore, linkHashV1 } from "@pp/bridge-spec/aztec/link"
import { registerContentHash } from "@pp/bridge-spec/aztec/register-hash"
import { ACTOR_NUMBER_MAX, registerSecretHash } from "@pp/bridge-spec/aztec/register-signer"
import { type Constrained, markConstrained, publicInput } from "./constrained"
import { verifyL1ToL2MessageMembership } from "./membership"
import type { InstancePreimage, LinkProof } from "./policy-signer"
import { type ValidityRefusal, ValidityRefusedError } from "./refusals"

type Hex = `0x${string}`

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
/** `LabelledToken`'s `constructor(str<31>, str<31>, u8, AztecAddress, AztecAddress)`; a test pins it to the artifact. */
export const TOKEN_CONSTRUCTOR = FunctionSelector.fromString("0x4f9a579a")

const L1_ADDRESS_LIMIT = 1n << 160n
const U32_LIMIT = 1n << 32n

const refuse = (code: ValidityRefusal): never => {
	throw new ValidityRefusedError(code)
}

/**
 * What a request's later checks read from its link: the deployment's addresses, the ASP key and window its registry was
 * deployed with, and the anchor's L1→L2 root.
 */
export type Link = {
	linkHash: Hex
	hub: AztecAddress
	token: AztecAddress
	registry: AztecAddress
	/** The ASP key, as lower-case L1 address hex, and its window in seconds: the registry's last two arguments. */
	aspTrust: { signer: Hex; windowSec: bigint }
	portal: EthAddress
	chainId: number
	rollupVersion: number
	l1ToL2Root: Fr
}

type Deploy = Pick<InstancePreimage, "salt" | "deployer" | "contractClassId" | "publicKeys">

/** The address `d` deploys to when its initializer `selector` takes `args`; neither instance carries immutables. */
async function addressOf(selector: FunctionSelector, d: Deploy, args: Fr[]): Promise<AztecAddress> {
	return computeContractAddressFromInstance({
		version: 2,
		salt: d.salt,
		deployer: d.deployer,
		originalContractClassId: d.contractClassId,
		initializationHash: await computeInitializationHashFromEncodedArgs(selector, args),
		immutablesHash: Fr.ZERO,
		publicKeys: d.publicKeys,
	})
}

/**
 * The registry the hub names, `named`, and its ASP key and window, once `p` derives it. The registry stores neither, so
 * its address is the only thing that binds them: a preimage for any other address could carry any key.
 */
async function registryOf(p: InstancePreimage, named: Fr): Promise<Pick<Link, "registry" | "aspTrust">> {
	const [, , , signer, window] = p.constructorArgs.map((a) => a.toBigInt()) as [bigint, bigint, bigint, bigint, bigint]
	if (!(signer > 0n && signer < L1_ADDRESS_LIMIT && window > 0n && window < U32_LIMIT)) refuse("S1_LINK_REGISTRY")
	const registry = await addressOf(ASP_REGISTRY_CONSTRUCTOR, p, p.constructorArgs)
	if (!registry.toField().equals(named)) refuse("S1_LINK_REGISTRY")
	return { registry, aspTrust: { signer: EthAddress.fromField(new Fr(signer)).toString() as Hex, windowSec: window } }
}

/** A `str<31>` argument from a factory word: the word's last 31 bytes, one field each, as `word_to_str` reads it. */
const wordChars = (word: Hex): Fr[] => [...Buffer.from(word.slice(2), "hex").subarray(1)].map((b) => new Fr(b))

/** The token's constructor arguments as the hub enqueues them, encoded. */
const tokenArgs = (m: LinkProof["metadata"], hub: AztecAddress, registry: Fr): Fr[] => [
	...wordChars(m.nameWord as Hex),
	...wordChars(m.symbolWord as Hex),
	new Fr(m.decimals),
	hub.toField(),
	registry,
]

/**
 * Checks that `hubPreimage` derives `core.hub` and that the hub holds `core`'s TEE registry and recipient: a token's
 * discovery takes outputs under the link these two name, so an S1 for another link is one it never shows.
 * @throws ValidityRefusedError `S1_LINK_HUB`
 */
export async function checkLinkHub(
	core: Pick<LinkCore, "hub" | "teeRegistry" | "teeL2Recipient">,
	hubPreimage: InstancePreimage,
): Promise<void> {
	const [, factory, , teeRegistry, teeL2Recipient] = hubPreimage.constructorArgs as [Fr, Fr, Fr, Fr, Fr]
	if (factory.toBigInt() >= L1_ADDRESS_LIMIT) refuse("S1_LINK_HUB")
	const hub = AztecAddress.fromStringUnsafe(core.hub)
	if (!(await addressOf(HUB_CONSTRUCTOR, hubPreimage, hubPreimage.constructorArgs)).equals(hub)) refuse("S1_LINK_HUB")
	if (!(teeRegistry.toBigInt() === BigInt(core.teeRegistry) && teeL2Recipient.toBigInt() === BigInt(core.teeL2Recipient)))
		refuse("S1_LINK_HUB")
}

/**
 * Checks that `proof` makes `core` one deployment of our hub and token, anchored at `anchor`.
 * @throws ValidityRefusedError with the code of the first check that fails, in `LINK_REFUSALS`' order
 */
export async function checkLink(core: LinkCore, proof: LinkProof, anchor: BlockHeader): Promise<Constrained<Link>> {
	if (!(core.chainId <= ACTOR_NUMBER_MAX && core.rollupVersion <= ACTOR_NUMBER_MAX)) refuse("S1_LINK_MALFORMED")
	let linkHash: Hex
	try {
		linkHash = linkHashV1(core)
	} catch {
		return refuse("S1_LINK_MALFORMED")
	}
	await checkLinkHub(core, proof.hubPreimage)
	const hub = AztecAddress.fromStringUnsafe(core.hub)
	const [tokenClassId, factory, registry] = proof.hubPreimage.constructorArgs as [Fr, Fr, Fr]
	const named = await registryOf(proof.aspRegistryPreimage, registry)

	const chainId = Number(core.chainId)
	const rollupVersion = Number(core.rollupVersion)
	const l1ToL2Root = publicInput(
		anchor.state.l1ToL2MessageTree.root,
		"S1 binds the anchor, which every reader proves into an archive L1 holds",
	)
	const { metadata: m } = proof
	// The factory writes each word as 31 bytes behind a zero byte, and the hub's `word_to_str` takes no wider word.
	if (![m.nameWord, m.symbolWord].every((w) => w.startsWith("0x00"))) refuse("S1_LINK_REGISTER")
	const content = Fr.fromHexString(await registerContentHash(proof.erc20, core.portal, m.nameWord, m.symbolWord, m.decimals))
	const register = new L1ToL2Message(
		new L1Actor(EthAddress.fromField(factory), chainId),
		new L2Actor(hub, rollupVersion),
		content,
		await registerSecretHash(),
		new Fr(proof.register.leafIndex),
	)
	await verifyL1ToL2MessageMembership(await register.hash(), proof.register, l1ToL2Root).catch(() => refuse("S1_LINK_REGISTER"))

	const tokenDeploy = {
		salt: new Fr(BigInt(proof.erc20)),
		deployer: hub,
		contractClassId: tokenClassId,
		publicKeys: PublicKeys.default(),
	}
	const token = await addressOf(TOKEN_CONSTRUCTOR, tokenDeploy, tokenArgs(m, hub, registry))
	if (!token.equals(AztecAddress.fromStringUnsafe(core.token))) refuse("S1_LINK_TOKEN")
	const portal = EthAddress.fromString(core.portal)
	const link = { linkHash, hub, token, ...named, portal, chainId, rollupVersion, l1ToL2Root }
	return markConstrained(link, "a hub L1 authenticates, the token and registry it names, and the anchor S1 binds")
}
