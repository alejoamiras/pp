/**
 * `deploy-tee-registry`'s three creations from the checkout's build: CertManager, NitroValidator over it, and
 * TeeRegistry over both, pinning the measured image's PCR0, the file's Aztec registry and rollup version, and its L2
 * recipient. They are planned at the deployer's next three nonces, so each constructor names the addresses the earlier
 * creations will take; the send loop signs each only at the nonce that puts it there.
 */
import { readFileSync } from "node:fs"
import { type Abi, type Address, encodeDeployData, getContractAddress, type Hex, isAddressEqual, size, type TransactionReceipt } from "viem"
import { CREATION_CODES, creationCodeHash, FORGE_OUT, forgeArtifact } from "./creation"
import { GuardError } from "./errors"
import type { LedgerRow } from "./sepolia-spend"
import type { TestnetDeployment } from "./schema"
import { addressWord, type PinnedRuntime, pcr0Hash, runtimeProblem, uintWord } from "./tee-pins"
import type { KeyedCreation, SendIo } from "./tee-send"
import { checkedRegistry, type RegistryTargets } from "./tee-targets"

/**
 * Each creation's gas limit. Sepolia's eth_call simulation needed 32,740,405, 29,433,689 and 16,712,441 at block
 * 12,377,787 (2026-12-20), almost all of it EIP-8037 state gas (1,530 per code byte, 183,600 per new account), which
 * the code's size fixes; each limit sits about 5% above. All three pass EIP-7825's 2^24 (TeeRegistry's measured total
 * does not, its limit does) and take EIP-8037's state reservoir, so they stand only where the chain admits such a
 * transaction: an endpoint that refuses one stops the run.
 */
export const TEE_CREATION_GAS = { CertManager: 34_400_000n, NitroValidator: 31_000_000n, TeeRegistry: 17_600_000n } as const

/** The run name `deploy-tee-registry` writes its ledger rows under, before its UTC time. */
export const DEPLOY_RUN = "deploy-tee-registry"

/**
 * One deploy per ledger: a reserve an earlier deploy wrote, landed or not, makes another the owner's call. Only a
 * reserve marks one: every broadcast follows its reserve, while a deploy's run name also stamps the receipts it
 * reconciles for other commands' earlier sends.
 * @throws GuardError `journal`
 */
export function assertNoEarlierDeploy(rows: readonly LedgerRow[]): void {
	const earlier = rows.find((r) => r.kind === "reserve" && r.run.startsWith(`${DEPLOY_RUN}-`))
	if (earlier) throw new GuardError("journal", `the ledger holds ${earlier.run}'s ${earlier.step}: another deploy is the owner's call`)
}

/** `io` with the one-deploy rule checked again inside the ledger lock, where the ledger's rows are final. */
export const withDeployAdmit = (io: SendIo): SendIo => ({ ...io, admit: assertNoEarlierDeploy })

export type TeePlan = { certManager: Address; nitroValidator: Address; registry: Address; txs: KeyedCreation[] }

type Network = Pick<TestnetDeployment["network"], "l1Registry" | "inbox" | "rollupVersion">

/**
 * The three creations at `nonce`, `nonce + 1` and `nonce + 2` from `from`, each with the check its simulation's
 * returned runtime must pass: the pinned code holding every immutable the plan gives it. Each creation code is held to
 * `creation-codes.json` as read for encoding, so the bytes checked are the bytes signed.
 * @throws GuardError `build` for an artifact off its pin
 */
export function planTeeDeploy(p: { from: Address; nonce: number; pcr0: Hex; network: Network; l2Recipient: Hex; out?: string }): TeePlan {
	const at = (k: number) => getContractAddress({ from: p.from, nonce: BigInt(p.nonce + k) })
	const [certManager, nitroValidator, registry] = [at(0), at(1), at(2)]
	const creation = (step: string, name: PinnedRuntime & keyof typeof TEE_CREATION_GAS, k: number, args: readonly unknown[]) => {
		const a = JSON.parse(readFileSync(forgeArtifact(name, p.out ?? FORGE_OUT), "utf8")) as { abi: Abi; bytecode: { object: Hex } }
		const [hash, bytes] = [creationCodeHash(a.bytecode.object), size(a.bytecode.object)]
		if (hash !== CREATION_CODES[name].hash || bytes !== CREATION_CODES[name].size)
			throw new GuardError("build", `${name}'s creation code is ${hash} (${bytes} bytes), committed ${CREATION_CODES[name].hash}`)
		const expected = IMMUTABLES[name]({ certManager, nitroValidator, network: p.network, l2Recipient: p.l2Recipient, pcr0: p.pcr0 })
		return {
			step,
			to: null,
			data: encodeDeployData({ abi: a.abi, bytecode: a.bytecode.object, args }),
			gas: TEE_CREATION_GAS[name],
			creates: at(k),
			check: (code: Hex) => runtimeProblem(name, code, expected),
		} satisfies KeyedCreation
	}
	const txs = [
		creation("cert-manager", "CertManager", 0, []),
		creation("nitro-validator", "NitroValidator", 1, [certManager]),
		creation("tee-registry", "TeeRegistry", 2, [
			pcr0Hash(p.pcr0),
			certManager,
			nitroValidator,
			p.network.l1Registry,
			BigInt(p.network.rollupVersion),
			p.l2Recipient,
		]),
	]
	return { certManager, nitroValidator, registry, txs }
}

type Planned = { certManager: Address; nitroValidator: Address; network: Network; l2Recipient: Hex; pcr0: Hex }

/** Each runtime's immutables as the plan sets them; TeeRegistry's Inbox is the one its constructor reads from the registry. */
const IMMUTABLES: Record<keyof typeof TEE_CREATION_GAS, (p: Planned) => Record<string, Hex>> = {
	CertManager: () => ({}),
	NitroValidator: (p) => ({ certManager: addressWord(p.certManager) }),
	TeeRegistry: (p) => ({
		TEE_CERT_MANAGER: addressWord(p.certManager),
		TEE_NITRO_VALIDATOR: addressWord(p.nitroValidator),
		INBOX: addressWord(p.network.inbox),
		ROLLUP_VERSION: uintWord(BigInt(p.network.rollupVersion)),
		L2_RECIPIENT: p.l2Recipient,
		PCR0_HASH: pcr0Hash(p.pcr0),
	}),
}

/**
 * The deployed registry, once each receipt created its planned address and the three runtimes hold their pins at the last
 * receipt's block, read by its hash as a canonical block: what the run's candidate records.
 * @throws Error for any mismatch: after the sends it is a failure, not a refusal, and no candidate is written
 */
export async function deployedRegistry(
	l1: Parameters<typeof checkedRegistry>[0],
	n: TestnetDeployment["network"],
	plan: TeePlan,
	receipts: readonly Pick<TransactionReceipt, "transactionHash" | "contractAddress" | "blockNumber" | "blockHash">[],
	l2Recipient: Hex,
	pcr0: Hex,
	pollMs = 3_000,
): Promise<RegistryTargets & { deployBlock: bigint }> {
	if (receipts.length !== plan.txs.length) throw new Error(`${receipts.length} receipts for ${plan.txs.length} creations`)
	for (const [k, r] of receipts.entries()) {
		const planned = plan.txs[k]?.creates as Address
		if (!r.contractAddress || !isAddressEqual(r.contractAddress, planned))
			throw new Error(`${r.transactionHash} created ${r.contractAddress ?? "nothing"}, not the planned ${planned}`)
	}
	const { registry, certManager, nitroValidator } = plan
	const last = receipts.at(-1) as (typeof receipts)[number]
	const at = { registry, certManager, nitroValidator }
	await checkedRegistry(l1, n, at, l2Recipient, pcr0, last.blockHash, pollMs).catch((e) => {
		throw new Error(`the three creations mined, yet at block ${last.blockHash}: ${e instanceof Error ? e.message : String(e)}`)
	})
	return { registry, certManager, nitroValidator, deployBlock: (receipts[0] as (typeof receipts)[number]).blockNumber }
}
