/**
 * The contracts `tee-register` and `cosign-settle` act on, held to their pins before any key is read. Through a portal:
 * the portal is its factory's clone of the implementation, and the implementation, TeeRegistry, CertManager and
 * NitroValidator each run the pinned code with every immutable the value the file and the image name. On a standalone
 * registry, which only `tee-register` takes: the file's TeeRegistry, CertManager and NitroValidator, the same way.
 */
import { portalRuntimeCode } from "@pp/bridge-core/portal-address"
import { type Address, getContractAddress, type Hash, type Hex, isAddressEqual, parseAbi, type PublicClient } from "viem"
import { GuardError } from "./errors"
import { reread } from "./reread"
import { portalPinsProblem } from "./portal-pins"
import { LOCAL } from "./network"
import { requireSections, type TestnetDeployment } from "./schema"
import { addressWord, pcr0Hash, type PinnedRuntime, runtimeProblem, TEST_ONLY_PCR0_HASHES, uintWord } from "./tee-pins"

export const TEE_REGISTRY_ABI = parseAbi([
	"function TEE_CERT_MANAGER() view returns (address)",
	"function TEE_NITRO_VALIDATOR() view returns (address)",
	"function INBOX() view returns (address)",
	"function PCR0_HASH() view returns (bytes32)",
	"function L2_RECIPIENT() view returns (bytes32)",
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
	"function verifiedAttestationLeaf(bytes32 attestationTbsKeccak, bytes32 leafCertHash) view returns (bool)",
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
export type Standalone = TestnetDeployment & Required<Pick<TestnetDeployment, "expected" | "tee">>
export type RegistryTargets = { registry: Address; certManager: Address; nitroValidator: Address }
export type TeeTargets = RegistryTargets & { portal: Address; implementation: Address }
type Reader = Pick<PublicClient, "getCode" | "readContract">

const refuse = (why: string): never => {
	throw new GuardError("pins", why)
}

async function pinned(
	l1: Reader,
	name: PinnedRuntime,
	address: Address,
	expected: Record<string, Hex>,
	blockHash?: Hash,
	pollMs = 3_000,
): Promise<void> {
	const code = await (blockHash
		? reread(() => l1.getCode({ address, blockHash, requireCanonical: true }), pollMs)
		: l1.getCode({ address }))
	if (!code || code === "0x") refuse(`${name} at ${address} has no code`)
	const problem = runtimeProblem(name, code as Hex, expected)
	if (problem) refuse(`${problem} (at ${address})`)
}

/**
 * Every contract the run acts on, each checked against its pin; the registry must pin `pcr0`, and so must the bridge's
 * recorded `pcr0Hash` when it has one, before any read. Beside a `tee` section the implementation must bind that
 * registry, which pins `expected.teeL2Recipient` and the section's CertManager and NitroValidator; otherwise the
 * registry is the generation's own and pins its hub.
 * @throws GuardError `pins`
 */
export async function checkedTargets(l1: Reader, d: Full, pcr0: Hex): Promise<TeeTargets> {
	const misplaced = portalPinsProblem(d)
	if (misplaced) refuse(misplaced)
	const pinnedHash = d.bridge.pcr0Hash
	if (pinnedHash !== undefined && pinnedHash.toLowerCase() !== pcr0Hash(pcr0).toLowerCase())
		refuse(`the bridge.pcr0Hash ${pinnedHash} the file records is not the measured image's ${pcr0Hash(pcr0)}`)
	const portal = d.bridge.portal
	const implementation = getContractAddress({ from: d.bridge.factory, nonce: 1n })
	const clone = await l1.getCode({ address: portal })
	if ((clone ?? "0x").toLowerCase() !== portalRuntimeCode(implementation, d.pool.asset).toLowerCase())
		refuse(`the portal ${portal} does not run the factory's clone of ${implementation}`)
	const registry = await l1.readContract({ address: implementation, abi: PORTAL_ABI, functionName: "TEE_REGISTRY" })
	if (d.tee && !isAddressEqual(registry, d.tee.registry))
		refuse(`the implementation ${implementation} binds the registry ${registry}, not the file's tee.registry ${d.tee.registry}`)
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
	if (d.tee) {
		const recipient = d.expected.teeL2Recipient ?? refuse("the file's tee section has no expected.teeL2Recipient to pin")
		const { certManager, nitroValidator } = d.tee
		await checkedRegistry(l1, n, { registry, certManager, nitroValidator }, recipient as Hex, pcr0)
		return { portal, implementation, registry, certManager, nitroValidator }
	}
	const certManager = await l1.readContract({ address: registry, abi: TEE_REGISTRY_ABI, functionName: "TEE_CERT_MANAGER" })
	const nitroValidator = await l1.readContract({ address: registry, abi: TEE_REGISTRY_ABI, functionName: "TEE_NITRO_VALIDATOR" })
	await checkedRegistry(l1, n, { registry, certManager, nitroValidator }, d.bridge.hub, pcr0)
	return { portal, implementation, registry, certManager, nitroValidator }
}

/**
 * The TeeRegistry, NitroValidator and CertManager at `at`, each on its pin: the registry naming those two, the file's
 * Inbox and rollup version, `l2Recipient`, and the hash of `pcr0`; NitroValidator naming that CertManager. Read at the
 * canonical block `blockHash` when given, which a lagging backend answers or errors on rather than serve a head without
 * the code, and is re-read on that error, `pollMs` apart; a code mismatch is never read again.
 * @throws GuardError `pins`; a read's error, as {@link reread}
 */
export async function checkedRegistry(
	l1: Reader,
	n: TestnetDeployment["network"],
	at: RegistryTargets,
	l2Recipient: Hex,
	pcr0: Hex,
	blockHash?: Hash,
	pollMs = 3_000,
): Promise<RegistryTargets> {
	return checkedRegistryPinning(l1, n, at, l2Recipient, pcr0Hash(pcr0), blockHash, pollMs)
}

/**
 * A rehearsal's pin of its stack's own registry, whose `L2_RECIPIENT` and `PCR0_HASH` must be the pin's.
 * @throws GuardError `pins`
 */
export async function stackRegistryPin(l1: Reader, registry: Address, pcr0HashWord: Hex, teeL2Recipient: Hex) {
	const read = <F extends "L2_RECIPIENT" | "PCR0_HASH" | "TEE_CERT_MANAGER" | "TEE_NITRO_VALIDATOR">(functionName: F) =>
		l1.readContract({ address: registry, abi: TEE_REGISTRY_ABI, functionName })
	const [recipient, hash, certManager, nitroValidator] = await Promise.all([
		read("L2_RECIPIENT"),
		read("PCR0_HASH"),
		read("TEE_CERT_MANAGER"),
		read("TEE_NITRO_VALIDATOR"),
	])
	if (recipient.toLowerCase() !== teeL2Recipient.toLowerCase())
		refuse(`the stack's registry ${registry} names L2_RECIPIENT ${recipient}, the bridge pins ${teeL2Recipient}`)
	if (hash.toLowerCase() !== pcr0HashWord.toLowerCase())
		refuse(`the stack's registry ${registry} pins PCR0_HASH ${hash}, the bridge pins ${pcr0HashWord}`)
	return {
		registry,
		certManager: certManager as Address,
		nitroValidator: nitroValidator as Address,
		pcr0Hash: pcr0HashWord,
		teeL2Recipient,
	}
}

/** {@link checkedRegistry} against a `PCR0_HASH` word rather than the PCR0 it hashes. */
async function checkedRegistryPinning(
	l1: Reader,
	n: TestnetDeployment["network"],
	at: RegistryTargets,
	l2Recipient: Hex,
	pcr0HashWord: Hex,
	blockHash?: Hash,
	pollMs = 3_000,
): Promise<RegistryTargets> {
	await pinned(
		l1,
		"TeeRegistry",
		at.registry,
		{
			TEE_CERT_MANAGER: addressWord(at.certManager),
			TEE_NITRO_VALIDATOR: addressWord(at.nitroValidator),
			INBOX: addressWord(n.inbox),
			ROLLUP_VERSION: uintWord(BigInt(n.rollupVersion)),
			L2_RECIPIENT: l2Recipient,
			PCR0_HASH: pcr0HashWord,
		},
		blockHash,
		pollMs,
	)
	await pinned(l1, "NitroValidator", at.nitroValidator, { certManager: addressWord(at.certManager) }, blockHash, pollMs)
	await pinned(l1, "CertManager", at.certManager, {}, blockHash, pollMs)
	return at
}

/**
 * Where `tee-register` registers: the registry the file's portal binds, held to the file's `tee` section when it has
 * one, or the file's standalone registry under its `expected.teeL2Recipient`.
 * @throws GuardError `pins`; Error for a file that names neither, or a bridge without its pool
 */
export async function registrationTargets(
	l1: Reader,
	d: TestnetDeployment & Required<Pick<TestnetDeployment, "expected">>,
	pcr0: Hex,
): Promise<RegistryTargets> {
	if (d.bridge) return checkedTargets(l1, requireSections(d, ["pool", "bridge"]) as Full, pcr0)
	if (!d.tee) throw new Error("deployment file has no bridge or tee section")
	const { registry, certManager, nitroValidator } = d.tee
	return checkedRegistry(l1, d.network, { registry, certManager, nitroValidator }, d.expected.teeL2Recipient as Hex, pcr0)
}

/**
 * The registry a bridge pins, held to that pin: a standalone one's TeeRegistry, CertManager and NitroValidator on their
 * code, with the pinned recipient and PCR0 hash, which off the local chain may be no TEST-ONLY image's; on the local
 * chain without a `tee` section, the stack's own registry, whose recipient and PCR0 hash must be the pin's. That the
 * implementation binds this registry is `checkBeforeOpen`'s check, through `openContextOf`. Returns the targets and the
 * pin; `undefined`, with no read, for a bridge without a pin.
 * @throws GuardError `pins`
 */
export async function checkedTeePin(l1: Reader, d: Full): Promise<(RegistryTargets & { pcr0Hash: Hex; teeL2Recipient: Hex }) | undefined> {
	const { teeRegistry, pcr0Hash: hash, teeL2Recipient } = d.bridge
	if (teeRegistry === undefined || hash === undefined || teeL2Recipient === undefined) return undefined
	if (!d.tee) {
		if (d.network.l1ChainId !== LOCAL) return refuse("the bridge pins a standalone registry the file has no tee section for")
		return stackRegistryPin(l1, teeRegistry, hash, teeL2Recipient)
	}
	if (d.network.l1ChainId !== LOCAL && TEST_ONLY_PCR0_HASHES.includes(hash.toLowerCase() as Hex))
		refuse(`the bridge pins PCR0 hash ${hash}, a TEST-ONLY image's, on chain ${d.network.l1ChainId}`)
	const { certManager, nitroValidator } = d.tee
	const at = await checkedRegistryPinning(l1, d.network, { registry: teeRegistry, certManager, nitroValidator }, teeL2Recipient, hash)
	return { ...at, pcr0Hash: hash, teeL2Recipient }
}
