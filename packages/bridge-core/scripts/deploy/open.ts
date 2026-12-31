/**
 * The R46 rule as one check both opening paths share, and the guardian's two writes. A pool spend
 * accepted while no hub can claim its message is stuck (a sweep never moves a clone's own token), so entries open only
 * once every binding reads back as expectations fixed before the deploy, never as the chain reports
 * them. Node only.
 */
import { RegistryAbi } from "@aztec-foundation/l1-artifacts/RegistryAbi"
import { RollupAbi } from "@aztec-foundation/l1-artifacts/RollupAbi"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { computeInitializationHashFromEncodedArgs } from "@aztec-labs/stdlib/contract"
import {
	type Account,
	type Address,
	bytesToHex,
	type Chain,
	concat,
	encodeFunctionData,
	getContractAddress,
	type Hash,
	type Hex,
	hexToBigInt,
	keccak256,
	numberToHex,
	type PublicClient,
	size,
	type TransactionReceipt,
	type WalletClient,
} from "viem"
import { tokenBridgeHubArtifact } from "../../src/artifacts"
import { aspRootRegistryArtifact } from "../../src/asp-registry-artifact"
import { classLockFault } from "../../src/class-lock"
import { isNotFound } from "../../src/client/attempts"
import { ASP_REGISTRY_CONSTRUCTOR, aspRegistryArgs } from "../../src/client/validity-request/link"
import { type ClientTiming, clientTiming, LOCAL_TIMING } from "../../src/client/timing"
import { PORTAL_FACTORY_ABI, TEE_REGISTRY_ABI } from "../../src/factory-abi"
import { assertGenerationBindings, rollupEndpointsOf } from "../../src/generation-bindings"
import { hubBindingAt, hubPortalAt } from "../../src/hub-l2"
import { artifactClassIds, deriveHub, type HubTee, NO_ASP_REGISTRY, registryClassId } from "../generation"
import { assertV1Hub } from "./v1-hub"

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

export type OpenL1 = Pick<PublicClient, "readContract" | "getCode" | "getBlock" | "getChainId">

/** The node reads the check makes; the full node client satisfies it. */
export interface OpenNode {
	getNodeInfo(): Promise<{
		l1ChainId: number
		rollupVersion: number
		l1ContractAddresses: {
			registryAddress: { toString(): string }
			rollupAddress: { toString(): string }
			inboxAddress: { toString(): string }
			outboxAddress: { toString(): string }
		}
	}>
	getContract(address: AztecAddress): Promise<
		| {
				currentContractClassId: { toString(): string }
				initializationHash: { toString(): string }
				immutablesHash: { toString(): string }
		  }
		| undefined
	>
	getContractClass(id: Fr): Promise<unknown>
	getPublicStorageAt(block: "latest", contract: AztecAddress, slot: Fr): Promise<Fr>
}

export type ExpectedRollup = { l1Registry: Address; rollup: Address; inbox: Address; outbox: Address; rollupVersion: bigint }
export type RegistryRoles = { admin: Hex; poster: Hex; birthIntake: Hex }
/** The ASP key, by address, and window a registry is deployed with. */
export type AspTrust = { aspSigner: Address; aspWindowSec: number }
/** The registry's constructor arguments as a deploy recorded them; one recorded before it took the ASP pair has none. */
export type RecordedRegistryArgs = RegistryRoles & { aspSigner?: Address | undefined; aspWindowSec?: number | undefined }
/** `l2Token` is the hub's labelled token for `asset`; the later-process open requires it on every portal. */
export type OpenPortal = { asset: Address; portal: Address; l2Token?: Hex }

export interface OpenContext {
	chainId: number
	l1: OpenL1
	node: OpenNode
	factory: Address
	portals: readonly OpenPortal[]
	hub: Hex
	/** The ASP registry the hub passes to its tokens, as an Aztec address hex. */
	registry: Hex
	/**
	 * The registry's constructor arguments the deploy recorded, from which every validity link derives it; a non-zero
	 * registry without them is refused.
	 */
	registryArgs: RecordedRegistryArgs | undefined
	expected: {
		guardian: Address
		pool: Address
		rollup: ExpectedRollup
		/**
		 * The deploy's enclave registry input; absent, the implementation's need only hold code, and a checked hub is
		 * refused.
		 */
		teeRegistry?: Address
		/** The TEE pair the hub was deployed with, both zero for an unchecked hub; its address commits to it. */
		hubTee: HubTee
		registryRoles?: RegistryRoles
		/** The ASP key and window fixed before the deploy, which the recorded arguments must carry. */
		asp?: AspTrust | undefined
	}
}

export class OpenRefusedError extends Error {
	constructor(
		readonly check: string,
		readonly detail: string,
	) {
		super(`refusing to open entries: ${check}: ${detail}`)
		this.name = "OpenRefusedError"
	}
}

function same(check: string, actual: unknown, want: unknown): void {
	if (String(actual).toLowerCase() !== String(want).toLowerCase()) throw new OpenRefusedError(check, `${actual}, expected ${want}`)
}

type Head = { number: bigint; hash: Hash }

/** EIP-1898: a backend answers at this header's hash or not at all, never with another branch's state at its height. */
const at = (head: Head) => ({ blockHash: head.hash, requireCanonical: true }) as const

async function latestHead(l1: OpenL1): Promise<Head> {
	const { number, hash } = await l1.getBlock({ blockTag: "latest" })
	return { number, hash }
}

async function checkCanonicalRollup(l1: OpenL1, r: ExpectedRollup, head: Head): Promise<void> {
	same(
		"registry.getCanonicalRollup",
		await l1.readContract({ address: r.l1Registry, abi: RegistryAbi, functionName: "getCanonicalRollup", ...at(head) }),
		r.rollup,
	)
}

/**
 * The registry's canonical rollup and that rollup's inbox, outbox and version, at `head` or else a fresh latest one,
 * never `finalized`: an upgrade already mined after the finalized block must fail here.
 * @throws OpenRefusedError naming the first read that is not `r`'s
 */
export async function checkL1Rollup(l1: OpenL1, r: ExpectedRollup, head?: Head): Promise<void> {
	const h = head ?? (await latestHead(l1))
	await checkCanonicalRollup(l1, r, h)
	const rollup = { address: r.rollup, abi: RollupAbi, ...at(h) } as const
	same("rollup.getInbox", await l1.readContract({ ...rollup, functionName: "getInbox" }), r.inbox)
	same("rollup.getOutbox", await l1.readContract({ ...rollup, functionName: "getOutbox" }), r.outbox)
	same("rollup.getVersion", await l1.readContract({ ...rollup, functionName: "getVersion" }), r.rollupVersion)
}

/** {@link checkL1Rollup} at `head`, then the node's view of the same rollup. */
async function checkRollup(c: OpenContext, head: Head): Promise<void> {
	await checkL1Rollup(c.l1, c.expected.rollup, head)
	const r = c.expected.rollup
	const info = await c.node.getNodeInfo()
	same("node.l1ChainId", info.l1ChainId, c.chainId)
	same("node.registry", info.l1ContractAddresses.registryAddress, r.l1Registry)
	same("node.rollup", info.l1ContractAddresses.rollupAddress, r.rollup)
	const node = await rollupEndpointsOf(c.node)
	same("node.inbox", node.inbox, r.inbox)
	same("node.outbox", node.outbox, r.outbox)
	same("node.rollupVersion", node.rollupVersion, r.rollupVersion)
}

/** Refuses an instance whose class could still change, as the generation deploy does. */
async function checkLocked(c: OpenContext, check: string, instance: Hex): Promise<void> {
	const fault = await classLockFault(c.node, instance)
	if (fault) throw new OpenRefusedError(check, fault)
}

/**
 * A checked hub's pair is the enclave registry the deploy named, which the bindings hold the implementation to, and
 * that registry's L2 recipient read on L1: the registry whose co-signature each exit needs is the one its tokens'
 * discovery reads registrations from.
 */
async function checkHubTee(c: OpenContext, head: Head): Promise<void> {
	const { teeRegistry, teeL2Recipient } = c.expected.hubTee
	if (!/^0x[0-9a-fA-F]{40}$/.test(teeRegistry) || !/^0x[0-9a-fA-F]{64}$/.test(teeL2Recipient) || BigInt(teeL2Recipient) >= Fr.MODULUS)
		throw new OpenRefusedError("hub TEE pair", `${teeRegistry}, ${teeL2Recipient}: not an L1 address and a field`)
	if (BigInt(teeRegistry) === 0n && BigInt(teeL2Recipient) === 0n) return
	if (BigInt(teeRegistry) === 0n || BigInt(teeL2Recipient) === 0n)
		throw new OpenRefusedError("hub TEE pair", `${teeRegistry}, ${teeL2Recipient}: a checked hub names both`)
	if (c.expected.teeRegistry === undefined)
		throw new OpenRefusedError("hub TEE registry", "a checked hub needs the deploy's enclave registry to be held to")
	same("hub TEE registry", teeRegistry, c.expected.teeRegistry)
	const named = await c.l1.readContract({
		address: teeRegistry as Address,
		abi: TEE_REGISTRY_ABI,
		functionName: "L2_RECIPIENT",
		...at(head),
	})
	if (BigInt(named) !== BigInt(teeL2Recipient))
		throw new OpenRefusedError("hub TEE recipient", `${teeL2Recipient}, the registry names ${named}`)
}

/** The hub is salted with its factory and takes the token class, the registry and its TEE pair as constructor arguments. */
async function checkHub(c: OpenContext, tokenClassId: string, head: Head): Promise<void> {
	await checkHubTee(c, head)
	const tee = c.expected.hubTee
	same("hub address", (await deriveHub(tokenClassId, c.factory, c.registry, tee)).address.toString(), c.hub)
	await assertV1Hub(c.node, AztecAddress.fromStringUnsafe(c.hub), tokenBridgeHubArtifact)
	await checkLocked(c, "hub class lock", c.hub)
}

async function checkTokens(c: OpenContext, tokenClassId: string): Promise<void> {
	for (const p of c.portals) {
		if (!p.l2Token) continue
		same(`hub.token_of(${p.asset})`, await hubBindingAt(c.node, c.hub, p.asset), p.l2Token)
		same(`hub.portal_of(${p.l2Token})`, await hubPortalAt(c.node, c.hub, p.l2Token), p.portal)
		const token = await c.node.getContract(AztecAddress.fromStringUnsafe(p.l2Token))
		same(`${p.l2Token} class`, token?.currentContractClassId, tokenClassId)
		if (!(await c.node.getContractClass(Fr.fromHexString(tokenClassId))))
			throw new OpenRefusedError("token class", `${tokenClassId} is not published`)
	}
}

/** PublicImmutable packs its value first in a WithHash, and PublicMutable of one field holds it, so each role sits at its base slot. */
async function readRole(c: OpenContext, name: "admin" | "poster" | "birth_intake"): Promise<string> {
	const slot = aspRootRegistryArtifact.storageLayout[name]?.slot
	if (!slot) throw new Error(`the registry artifact declares no ${name} storage`)
	return (await c.node.getPublicStorageAt("latest", AztecAddress.fromStringUnsafe(c.registry), slot)).toString()
}

/**
 * A validity link derives the registry from the recorded arguments, so they must hold the ASP key and window, initialize
 * the deployed instance with no immutables, and carry the expected pair when one is given.
 */
async function checkRegistryArgs(c: OpenContext, deployed: Awaited<ReturnType<OpenNode["getContract"]>>): Promise<void> {
	const r = c.registryArgs
	if (r?.aspSigner === undefined || r.aspWindowSec === undefined)
		throw new OpenRefusedError("registry args", "the deploy recorded no ASP key and window, so no validity link binds the registry")
	const args = aspRegistryArgs({ ...r, aspSigner: r.aspSigner, aspWindowSec: r.aspWindowSec })
	same(
		"registry initializationHash",
		deployed?.initializationHash,
		await computeInitializationHashFromEncodedArgs(ASP_REGISTRY_CONSTRUCTOR, args),
	)
	same("registry immutablesHash", deployed?.immutablesHash, Fr.ZERO)
	if (!c.expected.asp) return
	same("registry ASP key", r.aspSigner, c.expected.asp.aspSigner)
	same("registry ASP window", r.aspWindowSec, c.expected.asp.aspWindowSec)
}

async function checkRegistry(c: OpenContext, registryClassId: string): Promise<void> {
	const roles = c.expected.registryRoles
	if (c.registry.toLowerCase() === NO_ASP_REGISTRY) {
		if (roles || c.registryArgs || c.expected.asp) throw new OpenRefusedError("registry", "the zero registry runs no checked spends")
		return
	}
	const deployed = await c.node.getContract(AztecAddress.fromStringUnsafe(c.registry))
	same("registry class", deployed?.currentContractClassId, registryClassId)
	await checkLocked(c, "registry class lock", c.registry)
	await checkRegistryArgs(c, deployed)
	if (!roles) return
	same("registry.admin", await readRole(c, "admin"), roles.admin)
	same("registry.poster", await readRole(c, "poster"), roles.poster)
	same("registry.birth_intake", await readRole(c, "birth_intake"), roles.birthIntake)
}

/**
 * Reads only, and throws at the first disagreement, in order: chain ids; the L1 registry's canonical
 * rollup, its Inbox, Outbox and version, and the node's, all equal to `expected.rollup`; every factory
 * and implementation binding (the implementation is the factory's nonce-1 CREATE), its rollup and
 * enclave registry included, and every portal; the hub address recomputed from its constructor
 * arguments, its v1 class and its class-update lock; each given L2 token's binding, the portal the hub records for
 * it, and its published class; a non-zero registry's class, its class-update lock, its recorded arguments (they hold
 * the ASP key and window, initialize it, and carry the expected pair when given) and, when given, its roles, while the
 * zero registry has no roles, record or pair; no pending owner; and that head still canonical. Every L1 read is at one
 * head's hash.
 * @throws OpenRefusedError, BindingMismatchError or LegacyHubError; a failed read rejects with its own error.
 */
export async function checkBeforeOpen(c: OpenContext): Promise<void> {
	if (c.portals.length === 0) throw new OpenRefusedError("portals", "none given")
	same("l1.chainId", await c.l1.getChainId(), c.chainId)
	const head = await latestHead(c.l1)
	await checkRollup(c, head)
	const r = c.expected.rollup
	await assertGenerationBindings(
		c.l1,
		{
			factory: c.factory,
			implementation: getContractAddress({ from: c.factory, nonce: 1n }),
			hub: c.hub,
			guardian: c.expected.guardian,
			rollup: r.rollup,
			inbox: r.inbox,
			outbox: r.outbox,
			rollupVersion: r.rollupVersion,
			pool: c.expected.pool,
			teeRegistry: c.expected.teeRegistry,
			portals: c.portals.map((p) => ({ token: p.asset, portal: p.portal })),
		},
		"open",
		at(head),
	)
	const { tokenClassId } = await artifactClassIds()
	await checkHub(c, tokenClassId, head)
	await checkTokens(c, tokenClassId)
	await checkRegistry(c, await registryClassId())
	await checkNoPendingOwner(c, head)
	if ((await c.l1.getBlock({ blockNumber: head.number })).hash !== head.hash)
		throw new OpenRefusedError("l1 head", "reorged during the check")
}

async function checkNoPendingOwner(c: OpenContext, head: Head): Promise<void> {
	same(
		"factory.pendingOwner",
		await c.l1.readContract({ address: c.factory, abi: PORTAL_FACTORY_ABI, functionName: "pendingOwner", ...at(head) }),
		ZERO_ADDRESS,
	)
}

/**
 * The last reads before an open broadcasts, at a fresh head: what can change between {@link checkBeforeOpen}
 * and the send without a deploy, the registry's canonical rollup and a pending ownership transfer.
 * @throws OpenRefusedError
 */
export async function checkStillOpenable(c: OpenContext): Promise<void> {
	const head = await latestHead(c.l1)
	await checkCanonicalRollup(c.l1, c.expected.rollup, head)
	await checkNoPendingOwner(c, head)
}

// ─── The guardian's writes ───────────────────────────────────────────────────

export type GuardianWallet = Pick<WalletClient, "prepareTransactionRequest" | "signTransaction" | "sendRawTransaction" | "getChainId"> & {
	account: Account
	chain?: Chain
}

export type GuardianL1 = OpenL1 &
	Pick<
		PublicClient,
		"waitForTransactionReceipt" | "getTransactionReceipt" | "getTransactionCount" | "estimateFeesPerGas" | "estimateGas" | "call"
	>

/**
 * Called with the signed transaction's hash and nonce before it is broadcast, so a lost response still names it,
 * and with the gas limit and fee fields it was signed at.
 */
export type OnSigned = (s: { hash: Hash; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => void

async function assertGuardian(chainId: number, guardian: GuardianWallet, l1: OpenL1, want?: Address): Promise<void> {
	same("l1.chainId", await l1.getChainId(), chainId)
	same("wallet.chainId", await guardian.getChainId(), chainId)
	if (guardian.chain) same("wallet.chain", guardian.chain.id, chainId)
	if (want) same("guardian", guardian.account.address, want)
}

type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
type Signed = Fees & { hash: Hash; nonce: number; gas: bigint; serialized: Hex }
/** An open's gas limit and fee fields, so it costs at most `gas × maxFeePerGas`. */
export type OpenCaps = Fees & { gas: bigint }

const atLeast = (a: bigint, b: bigint) => (a > b ? a : b)
/** 1.25 times `x`, rounded up: above every client's replacement bump (geth's is 10%). */
const outbid = (x: bigint) => (x * 5n + 3n) / 4n

/** `factor` times the estimate, each field raised to outbid `pending` when given. */
function feesOf(est: Fees, factor: bigint, pending?: Fees): Fees {
	return {
		maxFeePerGas: atLeast(est.maxFeePerGas * factor, pending ? outbid(pending.maxFeePerGas) : 0n),
		maxPriorityFeePerGas: atLeast(est.maxPriorityFeePerGas * factor, pending ? outbid(pending.maxPriorityFeePerGas) : 0n),
	}
}

/** A pause's fresh calldata suffix: at most 256 more gas, 16 per nonzero byte. */
const PAUSE_SALT_BYTES = 16

async function signEntriesPaused(
	l1: GuardianL1,
	guardian: GuardianWallet,
	factory: Address,
	paused: boolean,
	o: {
		nonce?: number
		feeFactor?: bigint
		outbid?: PendingTx
		caps?: OpenCaps
		beforeSign?: BeforePauseSign
		resend?: boolean
		minGas?: bigint
	},
): Promise<Signed> {
	const call = encodeFunctionData({ abi: PORTAL_FACTORY_ABI, functionName: "setEntriesPaused", args: [paused] })
	// A pause carries 16 fresh bytes after its argument, which the contract's decoder ignores: no two signatures are the
	// same bytes, so a receipt found by a pause's hash is that signature's own, never an earlier run's at the same nonce.
	const data = paused ? concat([call, bytesToHex(crypto.getRandomValues(new Uint8Array(PAUSE_SALT_BYTES)))]) : call
	const priced = o.caps ?? (o.feeFactor ? feesOf(await l1.estimateFeesPerGas(), o.feeFactor, o.outbid) : undefined)
	// viem estimates a missing gas limit with the request's fee fields, which a geth node checks against the latest
	// block's base fee and the sender's balance; estimated without them, a pause the base fee outran still reaches
	// `beforeSign`, and one a falling base fee lets land is not refused by the estimate.
	const estimate = async () => {
		const gas = await l1.estimateGas({ account: guardian.account.address, to: factory, data })
		return o.minGas !== undefined && o.minGas > gas ? o.minGas : gas
	}
	const fees = priced && !o.caps ? { ...priced, gas: await estimate() } : priced
	const request = await guardian.prepareTransactionRequest({
		account: guardian.account,
		chain: guardian.chain,
		to: factory,
		data,
		...(o.nonce === undefined ? {} : { nonce: o.nonce }),
		...(fees && { ...fees, type: "eip1559" }),
	} as never)
	// viem's `eth_fillTransaction` path takes gas, fees, nonce and type from the endpoint's answer. Anvil's also
	// adds a `gasPrice`, which a type-2 transaction never signs; only a capped open refuses it.
	const want = { ...(fees && { ...fees, type: "eip1559" }), ...(o.nonce !== undefined && { nonce: o.nonce }) }
	assertPrepared(request as Record<string, unknown>, want, o.caps !== undefined)
	const final = request as unknown as Fees & { nonce: number; gas: bigint }
	const fields = { gas: final.gas, maxFeePerGas: final.maxFeePerGas, maxPriorityFeePerGas: final.maxPriorityFeePerGas }
	await o.beforeSign?.({
		nonce: final.nonce,
		...fields,
		factor: o.feeFactor ?? 1n,
		...(o.outbid && { replacing: o.outbid }),
		...(o.resend && { resend: true }),
	})
	const serialized = (await guardian.signTransaction(request as never)) as Hex
	return { hash: keccak256(serialized), nonce: final.nonce, ...fields, serialized }
}

const FOREIGN_FIELDS = ["gasPrice", "maxFeePerBlobGas", "blobVersionedHashes", "blobs", "authorizationList"] as const

/**
 * @throws Error before anything is signed, naming the first field of `want` the prepared request does not
 *   carry exactly, or, when `capped`, a legacy-fee, blob or authorization field it gained
 */
function assertPrepared(request: Record<string, unknown>, want: Record<string, unknown>, capped: boolean): void {
	for (const [field, value] of Object.entries(want))
		if (request[field] !== value) throw new Error(`the wallet prepared ${field} ${String(request[field])}, not ${String(value)}`)
	const foreign = capped && FOREIGN_FIELDS.find((f) => request[f] !== undefined)
	if (foreign) throw new Error(`the wallet prepared ${foreign}, which this open does not carry`)
}

/** `entriesPaused` at `blockHash`, or at the latest block when absent. */
async function pausedAt(l1: OpenL1, factory: Address, blockHash?: Hash): Promise<boolean> {
	return l1.readContract({
		address: factory,
		abi: PORTAL_FACTORY_ABI,
		functionName: "entriesPaused",
		...(blockHash === undefined ? {} : { blockHash, requireCanonical: true }),
	})
}

/**
 * The later-process open. Refuses before any write unless `expected.registryRoles` and `expected.asp` are set, every
 * portal names its L2 token, the reader's, the wallet's and the node's L1 chain ids all equal
 * `c.chainId`, the account is the expected guardian, and {@link checkBeforeOpen} passes. Signs, runs
 * {@link checkStillOpenable}, reports the hash and nonce, then broadcasts; requires its own receipt,
 * successful, and entries open at the receipt's block. The one transaction it sends carries `caps` and
 * `nonce` when given, else the wallet's own estimate and count; a failure after signing names the caps.
 * @throws Error naming both hashes when another transaction at the nonce mined instead
 */
export async function openDeployedEntries(
	c: OpenContext & { l1: GuardianL1 },
	guardian: GuardianWallet,
	o: { timing?: ClientTiming; onSigned?: OnSigned; caps?: OpenCaps; nonce?: number } = {},
): Promise<Hash> {
	const l1 = c.l1
	if (!c.expected.registryRoles) throw new OpenRefusedError("registryRoles", "a later-process open checks the registry's roles")
	if (!c.expected.asp) throw new OpenRefusedError("asp", "a later-process open checks the registry's ASP key and window")
	if (c.portals.some((p) => !p.l2Token)) throw new OpenRefusedError("portals", "every portal must name its L2 token")
	await assertGuardian(c.chainId, guardian, l1, c.expected.guardian)
	await checkBeforeOpen(c)
	const signed = await signEntriesPaused(l1, guardian, c.factory, false, {
		...(o.caps && { caps: o.caps }),
		...(o.nonce !== undefined && { nonce: o.nonce }),
	})
	await checkStillOpenable(c)
	const { serialized: _, ...fields } = signed
	o.onSigned?.(fields)
	try {
		await landOpen(l1, guardian, c.factory, signed, clientTiming(o.timing))
	} catch (e) {
		if (!o.caps) throw e
		const caps = `the open was capped at ${o.caps.gas} gas and ${o.caps.maxFeePerGas} wei per gas`
		// First, so a printer that shows one line still shows the caps.
		throw new Error(`${caps}; ${e instanceof Error ? e.message : String(e)}`, { cause: e })
	}
	return signed.hash
}

/** Broadcasts the signed open and requires its own successful receipt, with entries open at its block. */
async function landOpen(l1: GuardianL1, guardian: GuardianWallet, factory: Address, signed: Signed, timing: ClientTiming): Promise<void> {
	await guardian.sendRawTransaction({ serializedTransaction: signed.serialized })
	const receipt = await l1.waitForTransactionReceipt({
		hash: signed.hash,
		timeout: timing.receiptTimeoutMs,
		pollingInterval: timing.pollingIntervalMs,
	})
	if (receipt.transactionHash.toLowerCase() !== signed.hash.toLowerCase())
		throw new Error(`${receipt.transactionHash} mined at this open's nonce instead of ${signed.hash}`)
	if (receipt.status !== "success") throw new Error(`setEntriesPaused(false) reverted (${signed.hash})`)
	if (await pausedAt(l1, factory, receipt.blockHash)) throw new Error(`entries still paused at block ${receipt.blockNumber}`)
}

// ─── Pause ───────────────────────────────────────────────────────────────────

export type PauseCode = "PAUSE_BLOCKED" | "PAUSE_STALLED" | "PAUSE_NONCE_OCCUPIED" | "PAUSE_UNFINALIZED" | "PAUSE_UNCONFIRMED"

/**
 * A pause that did not complete. `nonce` is the one the owner acts on: the gap, the stalled or the
 * occupied one. `hash` is this run's own pause at that nonce when it signed one, which is what a
 * replacement outbids after PAUSE_STALLED.
 */
export class PauseError extends Error {
	/**
	 * @param reason for a read that failed after a send: what failed and the error's class name, fixed words a caller
	 *   can print where it must not print an endpoint's own text
	 * @param signed when the run gave up after its sends: every hash it signed, in order, for the owner to look up
	 */
	constructor(
		readonly code: PauseCode,
		readonly nonce: number,
		detail: string,
		readonly hash?: Hash,
		readonly reason?: string,
		readonly signed?: readonly Hash[],
	) {
		super(`${code} at nonce ${nonce}: ${detail}`)
		this.name = "PauseError"
	}
}

/** A pause its caller's {@link BeforePauseSign} refused: nothing was signed, and `message` is the caller's own words. */
export class PauseRefusedError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "PauseRefusedError"
	}
}

/**
 * A pause about to be signed: its final nonce, gas limit and fee fields, the factor its estimate was scaled by, the
 * pending transaction it outbids, if any, and `resend` when an earlier send of the same run did not hold, so this one
 * goes to a fresh nonce.
 */
export type PauseSigning = Fees & { nonce: number; gas: bigint; factor: bigint; replacing?: PendingTx; resend?: true }

/** Checks a pause before it is signed; throws {@link PauseRefusedError} to sign nothing. */
export type BeforePauseSign = (tx: PauseSigning) => Promise<void>

export type PauseWaits = { stallMs: number; finalityMs: number }
export const PAUSE_WAITS: PauseWaits = Object.freeze({ stallMs: 600_000, finalityMs: 1_800_000 })

/** The pending transaction a replacement outbids, as an endpoint reported it. */
export type PendingTx = Fees & { hash: Hash; from: Address; nonce: number }

export type PauseOptions = {
	/** The owner's manual branch after PAUSE_BLOCKED, PAUSE_STALLED or PAUSE_NONCE_OCCUPIED. */
	nonce?: number
	/**
	 * Replaces the guardian's pending transaction at `nonce`: each fee field at least four times the
	 * estimate and 1.25 times the pending transaction's own. Its fees are an endpoint's answer, so only
	 * `beforeSign` and the guardian's balance bound what the replacement pays.
	 */
	replace?: PendingTx
	timing?: ClientTiming
	waits?: PauseWaits
	onSigned?: OnSigned
	/** Runs before every signature, the automatic resends' included, with the fields that would be signed. */
	beforeSign?: BeforePauseSign
	/**
	 * The least gas limit a pause signs with. A node estimates on its latest state, where entries a pending open is
	 * about to reopen are still paused and the write costs nothing new; mined after that open, the pause writes the
	 * slot afresh and would run out of the estimated gas.
	 */
	minGas?: bigint
}

export type PauseResult = { hash: Hash; nonce: number; wasPaused: boolean }

function errorText(e: unknown): string {
	const parts: string[] = []
	for (let cur = e as { message?: string; details?: string; cause?: unknown } | undefined; cur; cur = cur.cause as typeof cur)
		parts.push(String(cur.message ?? ""), String(cur.details ?? ""))
	return parts.join("\n")
}

/**
 * The endpoint's words for a send that a send path reported as losing its nonce to another transaction.
 * A send path keeps an endpoint's words in `data`, out of `message`, so no client retries on a rate
 * limit's wording; matched by shape along the cause chain, since bridge-core does not depend on pp-env.
 */
function conflictWords(e: unknown): string | undefined {
	for (let cur = e as { name?: unknown; kind?: unknown; data?: unknown; cause?: unknown } | undefined; cur; cur = cur.cause as typeof cur)
		if (cur.name === "SendPathError" && cur.kind === "conflict" && typeof cur.data === "string") return cur.data
	return undefined
}

type Sent = { hash: Hash; nonce: number; serialized: Hex; taken?: true }

/** `e`'s class name when it is a plain identifier, else "Error": never text an endpoint could have put there. */
function nameOf(e: unknown): string {
	try {
		const name: unknown = e instanceof Error ? e.name : undefined
		return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "Error"
	} catch {
		return "Error"
	}
}

/** PAUSE_UNCONFIRMED naming `sent`, for a failure after it was signed: never a bare RPC error without its hash. */
const unconfirmed = (sent: Sent, what: string, e: unknown) =>
	new PauseError(
		"PAUSE_UNCONFIRMED",
		sent.nonce,
		`${sent.hash} ${what}: ${e instanceof Error ? e.message : String(e)}`,
		sent.hash,
		`${what} (${nameOf(e)})`,
	)

async function sendPause(
	l1: GuardianL1,
	guardian: GuardianWallet,
	factory: Address,
	o: PauseOptions,
	nonce: number | undefined,
	replace: PendingTx | undefined,
	run: Run,
): Promise<Sent> {
	const address = guardian.account.address
	const chosen = nonce ?? (await countedNonce(l1, address, run))
	// The floor's nonce, when the counts name none higher, is the last send's: its bytes again, never a second signature
	// there. A reorg that freed it lets them land; counts that only lag see them refused, or find their own receipt again.
	const before = run.signed.get(chosen)
	if (before) return broadcast(guardian, { hash: before.hash, nonce: before.nonce, serialized: before.serialized })
	if (replace) {
		same("replace.from", replace.from, address)
		same("replace.nonce", replace.nonce, chosen)
	}
	const signed = await signEntriesPaused(l1, guardian, factory, true, {
		nonce: chosen,
		feeFactor: replace ? 4n : 2n,
		...(replace ? { outbid: replace } : {}),
		...(o.beforeSign ? { beforeSign: o.beforeSign } : {}),
		...(o.minGas === undefined ? {} : { minGas: o.minGas }),
		resend: run.signed.size > 0,
	})
	const { serialized, ...fields } = signed
	o.onSigned?.(fields)
	const sent = { hash: signed.hash, nonce: signed.nonce, serialized }
	run.signed.set(sent.nonce, sent)
	return broadcast(guardian, sent)
}

/** The higher of the guardian's mined and pending counts, never below the run's floor; notes the mined one in `run`. */
async function countedNonce(l1: GuardianL1, address: Address, run: Run): Promise<number> {
	const mined = await l1.getTransactionCount({ address, blockTag: "latest" })
	run.mined = Math.max(run.mined, mined)
	return Math.max(run.floor, mined, await l1.getTransactionCount({ address, blockTag: "pending" }))
}

/** What one {@link pauseEntries} run keeps between its sends. */
type Run = {
	/** Each nonce the run signed, with its bytes. */
	signed: Map<number, Sent>
	/**
	 * The least nonce a send may take: the last send's, or one above it once a finalized header held that pause's block
	 * before a reopen. A send below would pause ahead of whatever took the higher nonce, so a reorg that frees it and a
	 * lower one the chain never mines again ends the run PAUSE_BLOCKED at the lower, a gap a run at that nonce fills.
	 */
	floor: number
	/** The highest mined count the run read: past its last send's nonce + 1, another transaction mined after that send. */
	mined: number
}

/** Sends `sent`'s bytes: `taken` when another transaction already took its nonce. */
async function broadcast(guardian: GuardianWallet, sent: Sent): Promise<Sent> {
	try {
		await guardian.sendRawTransaction({ serializedTransaction: sent.serialized })
		return sent
	} catch (e) {
		const text = conflictWords(e) ?? errorText(e)
		// geth's and anvil's answers to a transaction they already hold.
		if (/already known|transaction already imported/i.test(text)) return sent
		if (/nonce too low/i.test(text)) return { ...sent, taken: true }
		if (/replacement (?:transaction )?underpriced|replacement fee too low/i.test(text))
			throw new PauseError(
				"PAUSE_NONCE_OCCUPIED",
				sent.nonce,
				"a pending transaction holds this nonce: wait for it, or replace it by its hash (an open's is in its log)",
			)
		throw unconfirmed(sent, "was signed and its broadcast failed", e)
	}
}

/**
 * A receipt read that failed: a gateway's 404 or a lagging backend's "header not found" says nothing about the
 * receipt. A class, so no receipt an endpoint answers can read as one.
 */
class ReadFailed {
	constructor(readonly error: unknown) {}
}

async function receiptOf(l1: GuardianL1, hash: Hash): Promise<TransactionReceipt | ReadFailed | undefined> {
	try {
		return await l1.getTransactionReceipt({ hash })
	} catch (e) {
		return isNotFound(e) ? undefined : new ReadFailed(e)
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Receipt reads before a passed nonce counts as taken: the backend counting nonces can lead the one serving receipts. */
const OWN_RECEIPT_READS = 4

/**
 * `hash`'s receipt, or "taken" after {@link OWN_RECEIPT_READS} answers that it is absent; a failed read counts
 * for neither and is read again until `deadline`, then thrown.
 */
async function ownReceipt(l1: GuardianL1, hash: Hash, timing: ClientTiming, deadline: number): Promise<TransactionReceipt | "taken"> {
	for (let absent = 0; ; ) {
		const receipt = await receiptOf(l1, hash)
		if (receipt instanceof ReadFailed) {
			if (Date.now() >= deadline) throw receipt.error
		} else if (receipt) return receipt
		else if (++absent === OWN_RECEIPT_READS) return "taken"
		await sleep(timing.pollingIntervalMs)
	}
}

/** Its receipt, or "taken" once the guardian's mined nonce passes it without one. */
async function awaitPause(
	l1: GuardianL1,
	address: Address,
	sent: Sent,
	run: Run,
	timing: ClientTiming,
	waits: PauseWaits,
): Promise<TransactionReceipt | "taken"> {
	const deadline = Date.now() + waits.stallMs
	for (;;) {
		const receipt = await receiptOf(l1, sent.hash)
		if (receipt && !(receipt instanceof ReadFailed)) return receipt
		const mined = await l1.getTransactionCount({ address, blockTag: "latest" })
		run.mined = Math.max(run.mined, mined)
		if (mined > sent.nonce) return ownReceipt(l1, sent.hash, timing, deadline)
		if (Date.now() >= deadline) {
			if (mined < sent.nonce)
				throw new PauseError("PAUSE_BLOCKED", mined, `nonce ${mined} has not mined, and this pause waits behind it`)
			if (receipt) throw receipt.error
			throw new PauseError("PAUSE_STALLED", sent.nonce, "the next nonce has not mined at its fee", sent.hash)
		}
		await sleep(timing.pollingIntervalMs)
	}
}

/**
 * Init code whose creation result is one word, 1 when BLOCKHASH(`n`) is `hash`, else 0: run at a header's hash, it
 * asks whether that header's history holds `hash` at height `n`. It returns the word, never the hash, since a
 * creation result opening with 0xef is refused.
 */
const holdsCode = (n: bigint, hash: Hash): Hex => concat(["0x7f", hash, "0x67", numberToHex(n, { size: 8 }), "0x401460005260206000f3"])

/**
 * Whether `finalized`'s history holds the receipt's block; at the header's own height, where BLOCKHASH answers 0, by
 * comparing hashes. BLOCKHASH reaches 256 blocks below the header, 51 minutes at 12 s: more than the default receipt
 * and finality waits (10 and 30 minutes) put between the pause's block and the header. Beyond it the answer is 0,
 * which reads as reorged out: a failure, never a pause.
 */
async function inFinalized(l1: GuardianL1, finalized: Head, receipt: TransactionReceipt): Promise<boolean> {
	if (receipt.blockNumber === finalized.number) return receipt.blockHash === finalized.hash
	const { data } = await l1.call({
		data: holdsCode(receipt.blockNumber, receipt.blockHash),
		blockHash: finalized.hash,
		requireCanonical: true,
	})
	const word = data !== undefined && size(data) === 32 ? hexToBigInt(data) : undefined
	if (word !== 0n && word !== 1n) throw new Error("the ancestry check answered neither 0 nor 1")
	return word === 1n
}

/**
 * "reopened" when entries are open at the pause's own block; "superseded" when, once a finalized header's history
 * holds that block, they are open at that header's hash or a fresh head's, as an open queued behind a nonce gap the
 * pause filled leaves them, its nonce then spent for good; else "paused".
 * @throws PauseError `PAUSE_UNCONFIRMED` when the finalized header's history does not hold the pause's block.
 */
async function confirmFinal(
	l1: GuardianL1,
	factory: Address,
	receipt: TransactionReceipt,
	sent: Sent,
	timing: ClientTiming,
	waits: PauseWaits,
): Promise<Confirmed> {
	// An open queued right behind the pause can run after it in the same block.
	if (!(await pausedAt(l1, factory, receipt.blockHash))) return "reopened"
	const deadline = Date.now() + waits.finalityMs
	let finalized = await l1.getBlock({ blockTag: "finalized" })
	while (finalized.number < receipt.blockNumber) {
		if (Date.now() >= deadline)
			throw new PauseError(
				"PAUSE_UNFINALIZED",
				sent.nonce,
				`block ${receipt.blockNumber} is past finalized ${finalized.number}`,
				sent.hash,
			)
		await sleep(timing.pollingIntervalMs)
		finalized = await l1.getBlock({ blockTag: "finalized" })
	}
	if (!(await inFinalized(l1, finalized, receipt)))
		throw new PauseError(
			"PAUSE_UNCONFIRMED",
			sent.nonce,
			`the pause's block ${receipt.blockNumber} is not in finalized block ${finalized.number}'s history`,
			sent.hash,
			"mined; its block was reorged out",
		)
	if (!(await pausedAt(l1, factory, finalized.hash))) return "superseded"
	const head = await headAtLeast(
		l1,
		finalized.number,
		Math.max(deadline, Date.now() + OWN_RECEIPT_READS * timing.pollingIntervalMs),
		timing,
	)
	if (!head)
		throw new PauseError(
			"PAUSE_UNCONFIRMED",
			sent.nonce,
			`the endpoint's head stayed below finalized block ${finalized.number}`,
			sent.hash,
			"final; the endpoint's head stayed below its finalized block",
		)
	return (await pausedAt(l1, factory, head.hash)) ? "paused" : "superseded"
}

type Confirmed = "paused" | "reopened" | "superseded"

/** A head at or above `floor` by `deadline`: a lagging backend's older head can predate an open that already mined. */
async function headAtLeast(l1: OpenL1, floor: bigint, deadline: number, timing: ClientTiming): Promise<Head | undefined> {
	for (;;) {
		const head = await latestHead(l1)
		if (head.number >= floor) return head
		if (Date.now() >= deadline) return undefined
		await sleep(timing.pollingIntervalMs)
	}
}

const PAUSE_SENDS = 3

/** Its receipt or "taken", as {@link awaitPause} or {@link ownReceipt} read it; a failed read names the send. */
async function landing(
	l1: GuardianL1,
	address: Address,
	sent: Sent,
	run: Run,
	timing: ClientTiming,
	waits: PauseWaits,
): Promise<TransactionReceipt | "taken"> {
	try {
		return sent.taken
			? await ownReceipt(l1, sent.hash, timing, Date.now() + waits.stallMs)
			: await awaitPause(l1, address, sent, run, timing, waits)
	} catch (e) {
		if (e instanceof PauseError) throw e
		throw unconfirmed(
			sent,
			sent.taken
				? "was signed, its broadcast found the nonce used, and reading its receipt failed"
				: "was sent; reading its receipt failed",
			e,
		)
	}
}

/** {@link confirmFinal} after a broadcast: a failed read there is `PAUSE_UNCONFIRMED` naming the send, never a bare RPC error. */
async function confirmed(
	l1: GuardianL1,
	factory: Address,
	receipt: TransactionReceipt,
	sent: Sent,
	timing: ClientTiming,
	waits: PauseWaits,
): Promise<Confirmed> {
	if (receipt.status !== "success")
		throw new PauseError(
			"PAUSE_UNCONFIRMED",
			sent.nonce,
			`setEntriesPaused(true) reverted (${sent.hash})`,
			sent.hash,
			"mined; it reverted",
		)
	try {
		return await confirmFinal(l1, factory, receipt, sent, timing, waits)
	} catch (e) {
		if (e instanceof PauseError) throw e
		throw unconfirmed(sent, "mined; reading its state failed", e)
	}
}

/**
 * Always writes `setEntriesPaused(true)` (idempotent on chain), at `o.nonce` if given, else at the
 * higher of the guardian's mined and pending nonce, so it mines after any open still in flight. Sends
 * again, at most {@link PAUSE_SENDS} sends in all, when another transaction takes its nonce or entries are open
 * again: at the counts' nonce, but never below the last send's, and above it when the finalized history held that
 * pause's block before entries reopened. The last send's nonce named again gets its bytes again, whatever came of
 * them, so the run never signs twice at one nonce and its last send holds the highest nonce it signed; every
 * signature carries fresh bytes (see {@link PAUSE_SALT_BYTES}), so a receipt found by a hash is that signature's own.
 * Done only when its receipt succeeded, a finalized header's history holds the receipt's block, and entries are
 * paused at that header and at a fresh head after it. Before giving up after a last send it counted taken, unless a count
 * it read shows a nonce above that send's mined, it reads that send's receipt again, at most {@link LATE_RECEIPT_ROUNDS}
 * times, since the backend serving receipts can lag the one counting nonces; one that shows settles as any receipt does.
 * Needs only L1; never runs {@link checkBeforeOpen}.
 * No automatic fee replacement: the owner's manual branches are `o.nonce` and `o.replace`, which must name the
 * guardian's transaction at `o.nonce`.
 * @returns `wasPaused` is the read before sending, which an open still pending then does not show.
 * @throws PauseError naming what the owner acts on; `PAUSE_UNCONFIRMED` after the last send names its nonce, and every
 *   hash the run signed in `signed`.
 */
export async function pauseEntries(
	f: { chainId: number; l1: GuardianL1; factory: Address },
	guardian: GuardianWallet,
	o: PauseOptions = {},
): Promise<PauseResult> {
	await assertGuardian(f.chainId, guardian, f.l1)
	const timing = clientTiming(o.timing ?? LOCAL_TIMING)
	const waits = o.waits ?? PAUSE_WAITS
	const wasPaused = await pausedAt(f.l1, f.factory)
	let nonce = o.nonce
	let last: Last | undefined
	const run: Run = { signed: new Map(), floor: 0, mined: 0 }
	const giveUp = (then: string) => settleLate({ ...f, timing, waits, wasPaused }, run, last as Last, then)
	for (let send = 0; send < PAUSE_SENDS; send++) {
		if (send > 0) await sleep(timing.pollingIntervalMs)
		// Only the first send replaces: a later one is a nonce's own bytes again or a new pause at the counts' nonce.
		const replace = send === 0 ? o.replace : undefined
		const sent = await sendPause(f.l1, guardian, f.factory, o, nonce, replace, run).catch((e: unknown) => cannotSend(e, last))
		if (typeof sent === "string") return giveUp(sent)
		const landed = await landing(f.l1, guardian.account.address, sent, run, timing, waits)
		const outcome = landed === "taken" ? landed : await confirmed(f.l1, f.factory, landed, sent, timing, waits)
		if (outcome === "paused") return { hash: sent.hash, nonce: sent.nonce, wasPaused }
		last = didNotHold(run, sent, outcome)
		nonce = undefined
	}
	return giveUp(`after ${PAUSE_SENDS} sends`)
}

/** Why a run gives up when its next send cannot go out; a first send's failure, or a PauseError, is thrown as it is. */
function cannotSend(e: unknown, last: Last | undefined): string {
	if (!last || e instanceof PauseError) throw e
	// A refusal is the caller's own words, which name what to change; any other failure only its class.
	return e instanceof PauseRefusedError ? `the next send was refused: ${e.message}` : `preparing the next send failed (${nameOf(e)})`
}

/** Notes a send that did not hold in `run`: no later send goes below its nonce, and none to it once it is spent for good. */
function didNotHold(run: Run, sent: Sent, outcome: Last["outcome"]): Last {
	// A superseded nonce is spent for good: a send back there would find its old receipt, and a stale head could read paused.
	run.floor = Math.max(run.floor, outcome === "superseded" ? sent.nonce + 1 : sent.nonce)
	return { ...sent, outcome }
}

type Last = Sent & { outcome: "taken" | "reopened" | "superseded" }

/** What settling a run that is about to give up reads with. */
type Settling = { l1: GuardianL1; factory: Address; timing: ClientTiming; waits: PauseWaits; wasPaused: boolean }

/**
 * Reads of the last send's receipt before a run gives up, one poll apart, and polls of time they may take in all: about
 * 2 minutes at a 4 s poll, plus a read under way. A backend serving receipts more than ten blocks behind the one counting
 * nonces is stuck, and only a finalized read settles that.
 */
const LATE_RECEIPT_ROUNDS = 30

/** `sent`'s own receipt, if an endpoint shows it within {@link LATE_RECEIPT_ROUNDS} reads; a failed read counts as none. */
async function lateReceipt(l1: GuardianL1, sent: Sent, timing: ClientTiming): Promise<TransactionReceipt | undefined> {
	const deadline = Date.now() + LATE_RECEIPT_ROUNDS * timing.pollingIntervalMs
	for (let round = 0; round < LATE_RECEIPT_ROUNDS; round++) {
		if (round > 0) await sleep(timing.pollingIntervalMs)
		if (Date.now() > deadline) return undefined
		const receipt = await receiptOf(l1, sent.hash)
		if (receipt && !(receipt instanceof ReadFailed)) return receipt
	}
	return undefined
}

/**
 * Settles a run about to give up on `last`. Only a last send counted taken is read again, and only while no count the
 * run read shows a nonce above it mined: its nonce is then the highest known mined (see {@link Run.floor}), so its
 * receipt showing late means this pause holds it, as a receipt found in time does, and it goes through
 * {@link confirmed}. Behind a later nonce, mined by another transaction, a stale head could read it paused.
 * @throws PauseError `PAUSE_UNCONFIRMED` naming `last`, then `then`, and every hash the run signed; or what
 *   {@link confirmed} throws for its late receipt
 */
async function settleLate(s: Settling, run: Run, last: Last, then: string): Promise<PauseResult> {
	const signed = [...run.signed.values()].map((t) => t.hash)
	const late = last.outcome === "taken" && run.mined <= last.nonce + 1 ? await lateReceipt(s.l1, last, s.timing) : undefined
	if (!late) throw afterLast(last, then, signed)
	const outcome = await confirmed(s.l1, s.factory, late, last, s.timing, s.waits)
	if (outcome === "paused") return { hash: last.hash, nonce: last.nonce, wasPaused: s.wasPaused }
	throw afterLast({ ...last, outcome }, then, signed)
}

/** PAUSE_UNCONFIRMED naming the last send and why it did not hold, then `then`, and every hash the run signed. */
function afterLast(last: Last, then: string, signed: readonly Hash[]): PauseError {
	const why = last.outcome === "taken" ? "another transaction took the last send's nonce" : "entries reopened after the last pause"
	return new PauseError("PAUSE_UNCONFIRMED", last.nonce, `${why}, ${then}`, last.hash, `${why}, ${then}`, signed)
}
