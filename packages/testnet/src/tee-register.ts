/** `tee-register`'s plan and deadline: what still needs a transaction, and when the attestation is too old to try. */
import {
	type Address,
	encodeFunctionData,
	type Hash,
	type Hex,
	keccak256,
	type PublicClient,
	type TransactionReceipt,
	zeroHash,
} from "viem"
import { GuardError } from "./errors"
import type { AttestedEnclave } from "./tee-attestation"
import { LAG_POLLS, reread } from "./reread"
import { confirmedHash, type KeyedTx } from "./tee-send"
import { CERT_MANAGER_ABI, NITRO_VALIDATOR_ABI, TEE_REGISTRY_ABI, type RegistryTargets } from "./tee-targets"

/** Gas limits: ×1.15 of the largest receipts measured against these contracts, under EIP-7825's 2^24. */
export const REGISTER_GAS = {
	verifyTeeCACert: 16_100_000n,
	verifyTeeClientCert: 15_700_000n,
	verifyTeeAttestationHash: 11_100_000n,
	verifyTeeAttestationSig: 14_000_000n,
	// 641,876 against a capturing inbox; the real Inbox's tree insert is not in that figure, so the limit leaves room.
	registerTee: 1_500_000n,
} as const

const registeredAt = (l1: Pick<PublicClient, "readContract">, registry: Address, tee: Address, blockHash: Hash) =>
	l1.readContract({
		address: registry,
		abi: TEE_REGISTRY_ABI,
		functionName: "isTeeRegistered",
		args: [tee],
		blockHash,
		requireCanonical: true,
	})

/**
 * Whether the registry holds `tee` at `at`, read by its block hash as a canonical block: a backend on another fork, or
 * behind it, cannot answer a read at that number in its place. A backend that lacks the block is read again.
 * @throws the read's error, as {@link reread}
 */
export async function isRegistered(
	l1: Pick<PublicClient, "readContract">,
	registry: Address,
	tee: Address,
	at: Pick<TransactionReceipt, "blockHash">,
	pollMs = 3_000,
): Promise<boolean> {
	return reread(() => registeredAt(l1, registry, tee, at.blockHash), pollMs)
}

/**
 * Whether the registry holds `tee` at the latest confirmed block, `CONFIRMATIONS` below the head by parent hash and at
 * or past `minBlock`, the ledger's floor, so a registration a reorganization may still take back, or a stale fork's,
 * does not count, and none the ledger holds is missed. A backend that lacks the block has the head chosen again.
 * Returns that block, which the plan reads at.
 * @throws GuardError `gas` as {@link confirmedHash}; the read's error, as {@link reread}
 */
export async function registeredConfirmed(
	l1: Pick<PublicClient, "readContract" | "getBlock">,
	registry: Address,
	tee: Address,
	minBlock: bigint,
	pollMs = 3_000,
): Promise<{ registered: boolean; at: Hash; block: bigint }> {
	return reread(async () => {
		const { hash, number } = await confirmedHash(l1, pollMs, LAG_POLLS, minBlock)
		return { registered: await registeredAt(l1, registry, tee, hash), at: hash, block: number }
	}, pollMs)
}

/** The registry takes an attestation for 3,600 s of chain time: start by +30 min, and leave 300 s of margin. */
export const START_BY_S = 1_800n
export const FINISH_BY_S = 3_300n
/** Chain time each remaining transaction is allowed: its receipt and two confirmations. */
export const PER_TX_S = 60n

/**
 * Refuses a start past the attestation's time `t` + 30 min, and a transaction whose `left` transactions, this one
 * included, would end past `t` + 55 min, by the latest block's timestamp.
 * @throws GuardError `time`
 */
export function assertDeadline(t: bigint, latest: bigint, left: number, first: boolean): void {
	if (first && latest > t + START_BY_S)
		throw new GuardError("time", `chain time ${latest} is past the attestation's ${t} + ${START_BY_S} s; attest again`)
	if (latest + BigInt(left) * PER_TX_S > t + FINISH_BY_S)
		throw new GuardError(
			"time",
			`${left} transaction(s) left at chain time ${latest} would end past the attestation's ${t} + ${FINISH_BY_S} s`,
		)
}

/**
 * The most certificates a cabundle may hold, which bounds a run at `MAX_CA_BUNDLE + 3` sends; across reruns the
 * ledger's spend cap bounds them. The contracts set no count.
 */
const MAX_CA_BUNDLE = 4

/**
 * Refuses a cabundle of more than {@link MAX_CA_BUNDLE} certificates, before any transaction is planned and before the
 * key is read.
 * @throws GuardError `attestation`
 */
export function assertCaBundle(e: AttestedEnclave): void {
	const n = e.attestation.cabundle.length
	if (n > MAX_CA_BUNDLE) throw new GuardError("attestation", `cabundle holds ${n} certificates, over the limit of ${MAX_CA_BUNDLE}`)
}

const tx = (t: RegistryTargets, step: string, fn: keyof typeof REGISTER_GAS, args: readonly unknown[]): KeyedTx => ({
	step,
	to: t.registry,
	data: encodeFunctionData({ abi: TEE_REGISTRY_ABI, functionName: fn, args } as Parameters<typeof encodeFunctionData>[0]),
	gas: REGISTER_GAS[fn],
})

/**
 * The transactions that register `e`, in order: each certificate below the root that CertManager has not cached, the
 * leaf, the attestation's hash and signature unless NitroValidator holds them, then `registerTee`. Every read is at the
 * canonical block `at` when given, re-read while a backend lacks it, so the plan and the registration check see one
 * state; at the latest block otherwise.
 * @throws GuardError `attestation` as {@link assertCaBundle}, when cabundle[0] is not CertManager's root, or when the
 * attestation is staged against another leaf; a read's error, as {@link reread}
 */
export async function planRegistration(
	l1: Pick<PublicClient, "readContract">,
	t: RegistryTargets,
	e: AttestedEnclave,
	at?: Hash,
	pollMs = 3_000,
): Promise<KeyedTx[]> {
	assertCaBundle(e)
	const a = e.attestation
	const pin = at ? { blockHash: at, requireCanonical: true } : {}
	const read = <T>(f: () => Promise<T>): Promise<T> => (at ? reread(f, pollMs) : f())
	const cached = async (cert: Hex) =>
		(await read(() =>
			l1.readContract({ address: t.certManager, abi: CERT_MANAGER_ABI, functionName: "verified", args: [keccak256(cert)], ...pin }),
		)) !== "0x"
	const root = await read(() =>
		l1.readContract({ address: t.certManager, abi: CERT_MANAGER_ABI, functionName: "ROOT_CA_CERT_HASH", ...pin }),
	)
	if (keccak256(a.cabundle[0] as Hex) !== root)
		throw new GuardError("attestation", `cabundle[0] is not CertManager's pinned root ${root}`)
	const txs: KeyedTx[] = []
	for (let i = 1; i < a.cabundle.length; i++) {
		const cert = a.cabundle[i] as Hex
		if (!(await cached(cert))) txs.push(tx(t, `ca-cert-${i}`, "verifyTeeCACert", [cert, keccak256(a.cabundle[i - 1] as Hex)]))
	}
	const leafHash = keccak256(a.certificate)
	if (!(await cached(a.certificate)))
		txs.push(tx(t, "client-cert", "verifyTeeClientCert", [a.certificate, keccak256(a.cabundle.at(-1) as Hex)]))
	const tbsHash = keccak256(a.tbs)
	const staged = await read(() =>
		l1.readContract({
			address: t.nitroValidator,
			abi: NITRO_VALIDATOR_ABI,
			functionName: "attestationSha384",
			args: [tbsHash],
			...pin,
		}),
	)
	if (staged === "0x") txs.push(tx(t, "attestation-hash", "verifyTeeAttestationHash", [a.tbs]))
	const leaf = await read(() =>
		l1.readContract({
			address: t.nitroValidator,
			abi: NITRO_VALIDATOR_ABI,
			functionName: "verifiedAttestationLeaf",
			args: [tbsHash],
			...pin,
		}),
	)
	if (leaf === zeroHash) txs.push(tx(t, "attestation-sig", "verifyTeeAttestationSig", [tbsHash, a.signature, leafHash]))
	else if (leaf !== leafHash)
		throw new GuardError("attestation", `NitroValidator verified this attestation against leaf ${leaf}, not ${leafHash}`)
	const k = e.keys
	txs.push(tx(t, "register", "registerTee", [a.tbs, a.signature, k.publicKeyX, k.publicKeyY, k.encPubKeyX, k.encPubKeyY]))
	return txs
}
