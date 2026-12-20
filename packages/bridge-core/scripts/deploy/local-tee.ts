/**
 * The enclave registry a local stack's generation binds: Oxide's `TeeRegistry` over mock attestation that
 * passes any document, holding the public dev enclave key. Anyone can register a key on it, so it deploys
 * only over a loopback RPC to a chain that itself answers 31337. Node only; kept out of the `./deploy` and
 * `./sandbox` barrels the testnet CLI loads.
 */
import { DEV_ENCLAVE_KEY, LOCAL_PCR0, LocalEnclave, mockAttestation, type TeeKeys } from "@pp/tee-signer"
import { type Account, type Address, type Hex, keccak256, pad, stringToHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { isLoopbackUrl as isLoopbackRpc } from "../../src/stack-manifest"
import type { TeePin } from "../../src/client/tee-pin"
import type { L1Ctx } from "../l1-ctx"
import { CHAIN_ID, sandboxChain } from "../sandbox/constants"
import { deployEvm, writeL1 } from "../sandbox/l1"
import { evmAbi, missingEvmArtifacts } from "../script-artifacts"
import { createL1Clients, createNode } from "../script-bootstrap"

const DEPLOYED = ["MockCertManager", "MockNitroValidator", "TeeRegistry"] as const

/** The forge artifacts {@link deployLocalTeeRegistry} needs that are not built yet, as paths: empty when it can run. */
export const missingLocalTeeArtifacts = (): string[] => missingEvmArtifacts(DEPLOYED)

/** The registration message's L2 recipient: the registry refuses zero, and nothing on a local stack consumes the message. */
export const LOCAL_TEE_L2_RECIPIENT: Hex = pad(stringToHex("pp local tee"), { size: 32 })

export { isLoopbackRpc }

/** The enclave pin a local manifest carries for a registry {@link deployLocalTeeRegistry} deployed. */
export function localTeePin(teeRegistry: Address): TeePin {
	return { teeRegistry: teeRegistry.toLowerCase() as Address, pcr0Hash: keccak256(LOCAL_PCR0), teeL2Recipient: LOCAL_TEE_L2_RECIPIENT }
}

export type LocalTeeOptions = { l1Rpc: string; aztecNode: string; deployerKey: Hex }

/**
 * Deploys `MockCertManager`, `MockNitroValidator` and a `TeeRegistry` pinning `keccak256(LOCAL_PCR0)` on the
 * rollup the node follows, all from `deployerKey`, then, unless `devEnclave` is false, registers
 * `LocalEnclave(DEV_ENCLAVE_KEY)` with a mock attestation stamped at the chain's latest block. Without it the registry
 * holds no key until one is registered: the experimental generation's holds its policy signer's alone, so no co-signer
 * that skips the policy is taken. Every send moves the deployer's nonce, so a generation
 * deployed from the same key must predict its factory only after this resolves.
 * @returns the registry, once it reports the dev enclave registered when one is
 * @throws Error before any request when `l1Rpc` is not loopback, and before any send when the chain it
 *   answers for is not 31337
 */
export async function deployLocalTeeRegistry(o: LocalTeeOptions, { devEnclave = true } = {}): Promise<Address> {
	if (!isLoopbackRpc(o.l1Rpc)) throw new Error(`the mock enclave registry deploys over a loopback RPC only, not ${o.l1Rpc}`)
	const account = privateKeyToAccount(o.deployerKey)
	const l1 = { ...createL1Clients({ chain: sandboxChain(o.l1Rpc), rpcUrl: o.l1Rpc, account }), account } as unknown as L1Ctx
	const chainId = await l1.pub.getChainId()
	if (chainId !== CHAIN_ID) throw new Error(`the mock enclave registry deploys on chain ${CHAIN_ID} only, not ${chainId}`)
	const info = await createNode(o.aztecNode).getNodeInfo()
	const certs = await deployEvm(l1, "MockCertManager", [])
	const validator = await deployEvm(l1, "MockNitroValidator", [])
	await writeL1(l1, validator, evmAbi("MockNitroValidator"), "setCertManager", [certs])
	const registry = await deployEvm(l1, "TeeRegistry", [
		keccak256(LOCAL_PCR0),
		certs,
		validator,
		info.l1ContractAddresses.registryAddress.toString(),
		BigInt(info.rollupVersion),
		LOCAL_TEE_L2_RECIPIENT,
	])
	if (devEnclave) await registerDevEnclave(l1, validator, registry)
	return registry
}

async function registerDevEnclave(l1: L1Ctx, validator: Address, registry: Address): Promise<void> {
	const enclave = new LocalEnclave(DEV_ENCLAVE_KEY)
	await registerKeys(l1, validator, registry, enclave.keys, enclave.address)
}

/** Registers `keys` on `registry` through the mock `validator`, and checks the registry then holds `address`. */
async function registerKeys(l1: L1Ctx, validator: Address, registry: Address, keys: TeeKeys, address: Address): Promise<void> {
	const { attestationTbs, pcr0Start, userDataStart } = mockAttestation(keys)
	// The registry refuses an attestation more than an hour older than the block that registers it.
	const { timestamp } = await l1.pub.getBlock({ blockTag: "latest" })
	const ptrs = [timestamp * 1000n, BigInt(pcr0Start), BigInt(userDataStart)]
	await writeL1(l1, validator, evmAbi("MockNitroValidator"), "setRegistrationPtrs", ptrs)
	const { pubKeyX, pubKeyY, encPubKeyX, encPubKeyY } = keys
	const abi = evmAbi("TeeRegistry")
	await writeL1(l1, registry, abi, "registerTee", [attestationTbs, "0x", pubKeyX, pubKeyY, encPubKeyX, encPubKeyY])
	if (!(await l1.pub.readContract({ address: registry, abi, functionName: "isTeeRegistered", args: [address] })))
		throw new Error(`TeeRegistry ${registry} does not hold the enclave ${address} after registering it`)
}

export type LocalEnclaveRegistration = { l1Rpc: string; account: Account; teeRegistry: Address; keys: TeeKeys; address: Address }

/**
 * Registers an enclave that runs out of process, such as the local signer's stand-in enclave, on a registry
 * {@link deployLocalTeeRegistry} deployed: its mock validator takes the enclave's own keys, sent from `account`.
 * @throws Error before any request when `l1Rpc` is not loopback, and before any send when the chain it answers for
 *   is not 31337
 */
export async function registerLocalEnclave(o: LocalEnclaveRegistration): Promise<void> {
	if (!isLoopbackRpc(o.l1Rpc)) throw new Error(`a local enclave registers over a loopback RPC only, not ${o.l1Rpc}`)
	const { account } = o
	const l1 = { ...createL1Clients({ chain: sandboxChain(o.l1Rpc), rpcUrl: o.l1Rpc, account }), account } as unknown as L1Ctx
	const chainId = await l1.pub.getChainId()
	if (chainId !== CHAIN_ID) throw new Error(`a local enclave registers on chain ${CHAIN_ID} only, not ${chainId}`)
	const abi = evmAbi("TeeRegistry")
	const validator = (await l1.pub.readContract({ address: o.teeRegistry, abi, functionName: "TEE_NITRO_VALIDATOR" })) as Address
	await registerKeys(l1, validator, o.teeRegistry, o.keys, o.address)
}
