import { join } from "node:path"
import { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import {
	Contract,
	DefaultWaitOpts,
	getContractClassFromArtifact,
	getContractInstanceFromInstantiationParams,
	NO_WAIT,
} from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { createAztecNodeClient, waitForTx } from "@aztec-labs/aztec.js/node"
import { type TxHash, TxStatus } from "@aztec-labs/aztec.js/tx"
import { SPONSORED_FPC_SALT } from "@aztec-labs/constants"
import { SponsoredFPCContract } from "@aztec-labs/noir-contracts.js/SponsoredFPC"
import { EmbeddedWallet } from "@aztec-labs/wallets/embedded"
import { aspRootRegistryArtifact } from "@pp/bridge-core/asp-registry-artifact"
import { actorAccount, createActor, FEE_CEILING } from "@pp/bridge-core/sandbox"
import { type Hex, readRootRecord } from "@pp/label-paths"
import { labelledTokenArtifact } from "@pp/labelled-token"
import { BaseError, ContractFunctionRevertedError, createPublicClient, http, parseAbi } from "viem"
import { botSecret, localBotAccounts } from "./accounts"
import { fetchLeaves, fetchRoot } from "./asp"
import { liveBirthSource } from "./births/live"
import { BirthReader, NO_BIRTHS } from "./births/reader"
import type { L1Block, PostArgs } from "./decide"
import type { BotConfig } from "./handle"
import { type BlockSource, type L1Tag, selectBlock } from "./l1"
import type { Ports } from "./loop"
import { assertQuietAztecLogs } from "./log-level"
import { checkpointedTip, publishBlock } from "./tip"
import { fixed } from "./error-text"

const ASP_REGISTRY_ABI = parseAbi(["function latestASPRoot() view returns (uint256)", "error ASPRegistry_EmptyAssociationSet()"])

type Node = ReturnType<typeof createAztecNodeClient>
type BlockDataLike = { blockHash: { toString(): string }; header: { globalVariables: { timestamp: bigint } } }

/** A post once it is checkpointed. */
export type LivePost = { sequence: bigint; txHash: Hex; l2Block: number }

/** What the live adapters need, whichever entry builds them. */
export type LiveSpec = {
	l1Rpc: string
	aztecNode: string
	/** The L1 ASPRegistry whose `latestASPRoot` every posted pool root equals. */
	aspRegistry: Hex
	registry: Hex
	/** Labelled tokens whose births the intake approves; none keeps the birth root 0. */
	tokens: readonly Hex[]
	tag: L1Tag
	/** The wallet's PXE store, which the caller owns and removes. */
	store: string
	proverEnabled: boolean
	/** "node" leaves gas to the node's estimate; "ceiling" pays up to the sandbox's `FEE_CEILING`. */
	gas: "ceiling" | "node"
	postTimeoutSec: number
	/** The intake's secret is read only when `tokens` is non-empty. */
	secrets: { poster: Hex; intake?: Hex }
	aspRoot(): Promise<bigint>
	aspLeaves(): Promise<bigint[]>
	onPosted?(p: LivePost): void
	/** Refuse, before the poster's account deploys, unless the registry names the derived poster and intake. */
	checkRoles?: true
	/** Checked before the account deploy and before each post; it also ends a record read, a wait between its attempts included. */
	signal?: AbortSignal
	/** Birth receipt reads in flight at once; default 8. */
	readConcurrency?: number
}

export type Live = {
	ports: Ports
	self: bigint
	poster: Hex
	/** Derived only when the spec has tokens. */
	birthIntake?: Hex
	/** The registry's `poster` or `birth_intake` at Aztec block hash `at`, as a field. */
	role(name: "poster" | "birth_intake", at: Hex): Promise<bigint>
	blockNumber(): Promise<number>
	/** Stops the wallet; the caller then removes `store`. */
	stop(): Promise<void>
}

function l1Source(rpc: string) {
	// CCIP-read off: a contract another party controls must not answer a read with a URL to fetch.
	const client = createPublicClient({ transport: http(rpc), ccipRead: false })
	const header = (b: { number: bigint | null; hash: Hex | null; timestamp: bigint }): L1Block => ({
		number: b.number ?? 0n,
		hash: b.hash ?? "0x",
		timestamp: b.timestamp,
	})
	const blocks: BlockSource = {
		head: async (tag) => header(await client.getBlock({ blockTag: tag })),
		at: async (number) => header(await client.getBlock({ blockNumber: number })),
	}
	return { client, blocks }
}

async function blockAt(node: Node, number: number): Promise<{ hash: Hex; time: bigint }> {
	const data = (await node.getBlockData(number as never)) as BlockDataLike | undefined
	if (!data) throw fixed(new Error(`node: no block ${number}`))
	return { hash: data.blockHash.toString() as Hex, time: data.header.globalVariables.timestamp }
}

class BotWallet extends EmbeddedWallet {
	/** Syncs the PXE and returns the block it reads at; a query sent after this reads at that block or above. */
	async syncedBlock(): Promise<number> {
		await this.pxe.sync()
		return Number((await this.pxe.getSyncedBlockHeader()).getBlockNumber())
	}
}

/**
 * The registry's instance, refused unless it runs the class of the artifact this bot was built with: a bot built
 * from another tree would register a wrong artifact, which the PXE accepts silently, and then fail every tick.
 * Only the current class counts, since the bot reads the registry's present storage and never its history.
 */
async function registryInstance(s: LiveSpec, node: Node) {
	const registry = AztecAddress.fromStringUnsafe(s.registry)
	const instance = await node.getContract(registry)
	if (!instance) throw fixed(new Error(`node: no registry at ${s.registry}`))
	const { id } = await getContractClassFromArtifact(aspRootRegistryArtifact)
	const now = instance.currentContractClassId
	if (!now.equals(id)) throw fixed(new Error(`registry ${s.registry} runs class ${now}, not the ASP root registry's ${id}`))
	return { registry, instance }
}

async function walletFor(s: LiveSpec, node: Node) {
	assertQuietAztecLogs()
	const { registry, instance } = await registryInstance(s, node)
	const wallet = await BotWallet.create(s.aztecNode, {
		pxeConfig: { proverEnabled: s.proverEnabled, dataDirectory: s.store },
	})
	try {
		const fpc = await getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, { salt: new Fr(SPONSORED_FPC_SALT) })
		await wallet.registerContract(fpc, SponsoredFPCContract.artifact).catch(() => {})
		const paymentMethod = new SponsoredFeePaymentMethod(fpc.address)
		const fee = s.gas === "ceiling" ? { paymentMethod, gasSettings: FEE_CEILING } : { paymentMethod }
		await wallet.registerContract(instance, aspRootRegistryArtifact).catch(() => {})
		return { wallet, fee, registry: await Contract.at(registry, aspRootRegistryArtifact, wallet) }
	} catch (e) {
		await wallet.stop().catch(() => {})
		throw e
	}
}

/** The intake's account is registered locally and never deployed: decrypting needs only its keys. */
async function birthLeavesFor(
	s: LiveSpec,
	wallet: BotWallet,
	node: Node,
	log: Ports["log"],
): Promise<{ birthLeaves: Ports["birthLeaves"]; intake?: Hex }> {
	const tokens = s.tokens.map((t) => AztecAddress.fromStringUnsafe(t))
	if (tokens.length === 0) return { birthLeaves: async () => ({ leaves: [], counts: NO_BIRTHS }) }
	if (!s.secrets.intake) throw fixed(new Error("approving births needs the intake's secret"))
	const { address: intake } = await actorAccount(wallet, s.secrets.intake)
	const { id: classId } = await getContractClassFromArtifact(labelledTokenArtifact)
	for (const token of tokens) {
		const instance = await node.getContract(token)
		if (!instance) throw fixed(new Error(`node: no token at ${token}`))
		// The PXE registers a mismatched artifact silently and fails later on every sync. The original
		// class counts too: the scan reads the token's whole history, events from before an upgrade included.
		const { currentContractClassId: now, originalContractClassId: first } = instance
		if (!now.equals(classId) || !first.equals(classId))
			throw fixed(new Error(`token ${token} runs class ${now} (deployed as ${first}), not the labelled token's ${classId}`))
		await wallet.registerContract(instance, labelledTokenArtifact)
	}
	const src = await liveBirthSource({
		wallet,
		node: node as never,
		intake,
		artifact: labelledTokenArtifact,
		syncedBlock: () => wallet.syncedBlock(),
		blockHash: async (n) => (await blockAt(node, n)).hash,
	})
	const reader = new BirthReader(src, tokens, intake, log, s.readConcurrency ? { readConcurrency: s.readConcurrency } : {})
	return { birthLeaves: (tip) => reader.leaves(tip, tip.proven), intake: intake.toString() as Hex }
}

/** `latestASPRoot()` at `e`'s hash: a reorg after selection must fail the read, not pair `e`'s time with another block's root. */
async function aspRootAt(l1: ReturnType<typeof l1Source>, aspRegistry: Hex, e: L1Block): Promise<bigint | null> {
	try {
		return await l1.client.readContract({
			address: aspRegistry,
			abi: ASP_REGISTRY_ABI,
			functionName: "latestASPRoot",
			blockHash: e.hash,
			requireCanonical: true,
		})
	} catch (err) {
		const revert = err instanceof BaseError ? err.walk((x) => x instanceof ContractFunctionRevertedError) : null
		if (revert instanceof ContractFunctionRevertedError && revert.data?.errorName === "ASPRegistry_EmptyAssociationSet") return null
		throw err
	}
}

/** Refuses a start whose derived accounts are not the registry's roles at the checkpointed tip: every tick would halt. */
async function assertRoles(role: Live["role"], node: Node, poster: bigint, intake: Hex | undefined): Promise<void> {
	const { hash } = await checkpointedTip(node)
	if ((await role("poster", hash)) !== poster) throw fixed(new Error(`the registry's poster is not 0x${poster.toString(16)}`))
	if (intake && (await role("birth_intake", hash)) !== BigInt(intake))
		throw fixed(new Error(`the registry's birth intake is not ${intake}`))
}

/** The live adapters over `s`; a failed start stops the wallet it created. */
export async function liveFrom(s: LiveSpec, log: Ports["log"]): Promise<Live> {
	const node = createAztecNodeClient(s.aztecNode)
	const { wallet, fee, registry } = await walletFor(s, node)
	try {
		const births = await birthLeavesFor(s, wallet, node, log)
		const slots = aspRootRegistryArtifact.storageLayout
		const role = async (name: "poster" | "birth_intake", at: Hex) =>
			(await node.getPublicStorageAt({ hash: at } as never, registry.address, new Fr(slots[name]?.slot ?? Fr.ZERO))).toBigInt()
		if (s.checkRoles) await assertRoles(role, node, (await actorAccount(wallet, s.secrets.poster)).address.toBigInt(), births.intake)
		s.signal?.throwIfAborted()
		const actor = await createActor(
			wallet,
			node as never,
			fee,
			s.secrets.poster,
			undefined,
			(l) => log("account", { line: l }),
			s.signal,
		)
		const l1 = l1Source(s.l1Rpc)
		const send = { from: actor.address, fee, wait: { waitForStatus: TxStatus.CHECKPOINTED, timeout: s.postTimeoutSec } }
		const ports: Ports = {
			tip: () => checkpointedTip(node),
			// The record reader's errors are fixed words by its contract: a method, a status or a code, never a node's text.
			record: (at) =>
				readRootRecord({ aztecNode: s.aztecNode, registry: s.registry, at, signal: s.signal }).catch((e: unknown) => {
					throw e instanceof Error ? fixed(e) : e
				}),
			poster: (at) => role("poster", at),
			selectL1: (aztecTime, maxNumber) => selectBlock(l1.blocks, s.tag, aztecTime, maxNumber),
			l1PublishBlock: (tip) => publishBlock(node, tip),
			aspRootAt: (e) => aspRootAt(l1, s.aspRegistry, e),
			aspRoot: s.aspRoot,
			aspLeaves: s.aspLeaves,
			birthLeaves: births.birthLeaves,
			async post(a: PostArgs, sent: () => void) {
				// A proof already running when the signal aborts can still broadcast: one more correct root.
				s.signal?.throwIfAborted()
				const call = registry.methods.post_root(
					a.sequence,
					new Fr(a.poolRoot),
					new Fr(a.birthRoot),
					a.l1Block,
					a.rootTime,
					a.poolSize,
					a.birthSize,
				)
				// The wallet's send-then-wait, split at the hash: the same wait options, and the first poll one interval
				// after the send, as the wallet does it.
				const { txHash } = (await call.send({ ...send, wait: NO_WAIT } as never)) as unknown as { txHash: TxHash }
				sent()
				const receipt = await waitForTx(node, txHash, { ...send.wait, initialDelay: DefaultWaitOpts.interval })
				if (receipt.blockNumber === undefined) throw fixed(new Error("post_root: no block in its receipt"))
				const l2Block = Number(receipt.blockNumber)
				s.onPosted?.({ sequence: a.sequence, txHash: receipt.txHash.toString() as Hex, l2Block })
				return { inclusionTime: (await blockAt(node, l2Block)).time }
			},
			log,
		}
		return {
			ports,
			self: actor.address.toBigInt(),
			poster: actor.address.toString() as Hex,
			...(births.intake ? { birthIntake: births.intake } : {}),
			role,
			blockNumber: async () => Number(await node.getBlockNumber()),
			stop: () => wallet.stop(),
		}
	} catch (e) {
		await wallet.stop().catch(() => {})
		throw e
	}
}

/** The child's adapters: secrets bound to the stack, a store under `dataDir`, proving off, the sandbox fee ceiling. */
export async function livePorts(c: BotConfig, log: Ports["log"]): Promise<Live & { birthIntake: Hex }> {
	const expected = await localBotAccounts(c.stackRunId)
	const live = await liveFrom(
		{
			l1Rpc: c.manifest.l1Rpc,
			aztecNode: c.manifest.aztecNode,
			aspRegistry: c.manifest.pool.aspRegistry,
			registry: c.registry,
			tokens: c.tokens ?? [],
			tag: c.tag,
			store: join(c.dataDir as string, "pxe"),
			proverEnabled: false,
			gas: "ceiling",
			postTimeoutSec: 120,
			secrets: { poster: botSecret("poster", c.stackRunId), intake: botSecret("intake", c.stackRunId) },
			aspRoot: () => fetchRoot(c.manifest.pool.aspApiUrl),
			aspLeaves: () => fetchLeaves(c.manifest.pool.aspApiUrl),
		},
		log,
	)
	if (live.poster !== expected.poster) throw fixed(new Error(`poster derivation mismatch: ${live.poster} != ${expected.poster}`))
	if (live.birthIntake !== undefined && live.birthIntake !== expected.birthIntake)
		throw fixed(new Error(`intake derivation mismatch: ${live.birthIntake} != ${expected.birthIntake}`))
	return { ...live, birthIntake: expected.birthIntake }
}
