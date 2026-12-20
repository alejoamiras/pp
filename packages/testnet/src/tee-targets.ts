/**
 * The contracts `tee-register` and `cosign-settle` act on, found from the deployment file's portal and held to their
 * pins before any key is read: the portal is its factory's clone of the implementation, and the implementation,
 * TeeRegistry, CertManager and NitroValidator each run the pinned code with every immutable the value the file and
 * the image name.
 */
import { portalRuntimeCode } from "@pp/bridge-core/portal-address"
import { type Address, getContractAddress, type Hex, parseAbi, type PublicClient } from "viem"
import { GuardError } from "./errors"
import { portalPinsProblem } from "./portal-pins"
import type { TestnetDeployment } from "./schema"
import { addressWord, pcr0Hash, type PinnedRuntime, runtimeProblem, uintWord } from "./tee-pins"

export const TEE_REGISTRY_ABI = parseAbi([
	"function TEE_CERT_MANAGER() view returns (address)",
	"function TEE_NITRO_VALIDATOR() view returns (address)",
	"function INBOX() view returns (address)",
	"function PCR0_HASH() view returns (bytes32)",
	"function isTeeRegistered(address tee) view returns (bool)",
	"function verifyTeeCACert(bytes cert, bytes32 parentCertHash) returns (bytes32)",
	"function verifyTeeClientCert(bytes cert, bytes32 parentCertHash) returns (bytes32)",
	"function verifyTeeAttestationHash(bytes attestationTbs) returns (bytes32)",
	"function verifyTeeAttestationSig(bytes32 attestationTbsKeccak, bytes signature, bytes32 leafCertHash)",
	"function registerTee(bytes attestationTbs, bytes signature, bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encPubKeyX, bytes32 encPubKeyY) returns (bytes32, uint256)",
	"error TEERegistration__AlreadyRegistered()",
	"error TEERegistration__InvalidTEERegistrationUserData()",
	"error TEERegistration__StaleTEEAttestation()",
	"error TEERegistration__UnapprovedTEEPcr0(bytes32 pcr0Hash)",
])

export const CERT_MANAGER_ABI = parseAbi([
	"function verified(bytes32 certHash) view returns (bytes)",
	"function ROOT_CA_CERT_HASH() view returns (bytes32)",
])

export const NITRO_VALIDATOR_ABI = parseAbi([
	"function attestationSha384(bytes32 attestationTbsKeccak) view returns (bytes)",
	"function verifiedAttestationLeaf(bytes32 attestationTbsKeccak) view returns (bytes32)",
])

export const PORTAL_ABI = parseAbi([
	"function TEE_REGISTRY() view returns (address)",
	"struct Cosign { uint256 checkpointNumber; bytes32 exitId; bytes signature; }",
	"function settlePublicExit(address payee, uint256 amount, uint256 epoch, uint256 numCheckpointsInEpoch, uint256 leafIndex, bytes32[] path, Cosign cosign)",
	"error UnregisteredSigner(address signer)",
	"error CosignRejected()",
	"error ExitAlreadyPaid(bytes32 exitId)",
	"function exitPaid(bytes32 exitId) view returns (bool)",
	"event ExitSettled(address indexed payee, uint256 amount, uint256 indexed label, bytes32 indexed exitId, uint256 epoch, uint256 leafId)",
	"error ExceedsReserve(uint256 outstanding, uint256 amount)",
	"error UnknownCheckpoint(uint256 checkpointNumber)",
	"error UnprovenCheckpoint(uint256 checkpointNumber, uint256 proven)",
	"error PayeeIsPortal()",
	"error InexactTransfer()",
])

export type Full = TestnetDeployment & Required<Pick<TestnetDeployment, "expected" | "pool" | "bridge">>
export type TeeTargets = { portal: Address; implementation: Address; registry: Address; certManager: Address; nitroValidator: Address }
type Reader = Pick<PublicClient, "getCode" | "readContract">

const refuse = (why: string): never => {
	throw new GuardError("pins", why)
}

async function pinned(l1: Reader, name: PinnedRuntime, address: Address, expected: Record<string, Hex>): Promise<void> {
	const code = await l1.getCode({ address })
	if (!code || code === "0x") refuse(`${name} at ${address} has no code`)
	const problem = runtimeProblem(name, code as Hex, expected)
	if (problem) refuse(`${problem} (at ${address})`)
}

/**
 * Every contract the run acts on, each checked against its pin; the registry must pin `pcr0`.
 * @throws GuardError `pins`
 */
export async function checkedTargets(l1: Reader, d: Full, pcr0: Hex): Promise<TeeTargets> {
	const misplaced = portalPinsProblem(d)
	if (misplaced) refuse(misplaced)
	const portal = d.bridge.portal
	const implementation = getContractAddress({ from: d.bridge.factory, nonce: 1n })
	const clone = await l1.getCode({ address: portal })
	if ((clone ?? "0x").toLowerCase() !== portalRuntimeCode(implementation, d.pool.asset).toLowerCase())
		refuse(`the portal ${portal} does not run the factory's clone of ${implementation}`)
	const registry = await l1.readContract({ address: implementation, abi: PORTAL_ABI, functionName: "TEE_REGISTRY" })
	const n = d.network
	await pinned(l1, "ProcessorPortalImpl", implementation, {
		FACTORY: addressWord(d.bridge.factory),
		INBOX: addressWord(n.inbox),
		OUTBOX: addressWord(n.outbox),
		ROLLUP: addressWord(n.rollup),
		ROLLUP_VERSION: uintWord(BigInt(n.rollupVersion)),
		L2_HUB: d.bridge.hub,
		POOL: addressWord(d.pool.poolVault),
		TEE_REGISTRY: addressWord(registry),
		SELF: addressWord(implementation),
	})
	const certManager = await l1.readContract({ address: registry, abi: TEE_REGISTRY_ABI, functionName: "TEE_CERT_MANAGER" })
	const nitroValidator = await l1.readContract({ address: registry, abi: TEE_REGISTRY_ABI, functionName: "TEE_NITRO_VALIDATOR" })
	await pinned(l1, "TeeRegistry", registry, {
		TEE_CERT_MANAGER: addressWord(certManager),
		TEE_NITRO_VALIDATOR: addressWord(nitroValidator),
		INBOX: addressWord(n.inbox),
		ROLLUP_VERSION: uintWord(BigInt(n.rollupVersion)),
		L2_RECIPIENT: d.bridge.hub,
		PCR0_HASH: pcr0Hash(pcr0),
	})
	await pinned(l1, "NitroValidator", nitroValidator, { certManager: addressWord(certManager) })
	await pinned(l1, "CertManager", certManager, {})
	return { portal, implementation, registry, certManager, nitroValidator }
}
