import { join } from "node:path"
import { Contract, DefaultWaitOpts, getContractInstanceFromInstantiationParams, NO_WAIT } from "@aztec-labs/aztec.js/contracts"
import { SponsoredFeePaymentMethod } from "@aztec-labs/aztec.js/fee"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { createAztecNodeClient, waitForTx } from "@aztec-labs/aztec.js/node"
import { type TxHash, TxStatus } from "@aztec-labs/aztec.js/tx"
import { SPONSORED_FPC_SALT } from "@aztec-labs/constants"
import { SponsoredFPCContract } from "@aztec-labs/noir-contracts.js/SponsoredFPC"
import { EmbeddedWallet } from "@aztec-labs/wallets/embedded"
import { aspRootRegistryArtifact } from "@pp/bridge-core/asp-registry-artifact"
import { actorAccount, createActor, FEE_CEILING } from "@pp/bridge-core/sandbox"
import type { Hex } from "@pp/label-paths"
import { BaseError, ContractFunctionRevertedError, parseAbi } from "viem"
import { botSecret, localBotAccounts } from "./accounts"
import { fetchLeaves, fetchRoot } from "./asp"
import type { L1Block, PostArgs } from "./decide"
import type { BotConfig } from "./handle"
import { type BlockSource, type L1Tag, l1Client, selectBlock } from "./l1"
import type { Ports } from "./loop"
import { recordPort } from "./record-port"
import { registryInstance } from "./registry-instance"
import { assertQuietAztecLogs } from "./log-level"
import { checkpointedTip, publishBlock } from "./tip"
import { fixed } from "./error-text"

const ASP_REGISTRY_ABI = parseAbi(["function latestASPRoot() view returns (uint256)", "error ASPRegistry_EmptyAssociationSet()"])

type Node = ReturnType<typeof createAztecNodeClient>
type BlockDataLike = { header: { globalVariables: { timestamp: bigint } } }

/** A post once it is checkpointed. */
export type LivePost = { sequence: bigint; txHash: Hex; l2Block: number }

/** What the live adapters need, whichever entry builds them. */
export type LiveSpec = {
	l1Rpc: string
	aztecNode: string
	/** The L1 ASPRegistry whose `latestASPRoot` every posted pool root equals. */
	aspRegistry: Hex
	registry: Hex
	tag: L1Tag
	/** The wallet's PXE store, which the caller owns and removes. */
	store: string
	proverEnabled: boolean
	/** "node" leaves gas to the node's estimate; "ceiling" pays up to the sandbox's `FEE_CEILING`. */
	gas: "ceiling" | "node"
	postTimeoutSec: number
	secrets: { poster: Hex }
	aspRoot(): Promise<bigint>
	aspLeaves(): Promise<bigint[]>
	onPosted?(p: LivePost): void
	/** Refuse, before the poster's account deploys, unless the registry names the derived poster. */
	checkRoles?: true
	/** Checked before the account deploy and before each post; it also ends a record read, a wait between its attempts included. */
	signal?: AbortSignal
}

export type Live = {
	ports: Ports
	self: bigint
	poster: Hex
	blockNumber(): Promise<number>
	/** Stops the wallet; the caller then removes `store`. */
	stop(): Promise<void>
}

function l1Source(rpc: string) {
	const client = l1Client(rpc)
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

async function blockTime(node: Node, number: number): Promise<bigint> {
	const data = (await node.getBlockData(number as never)) as BlockDataLike | undefined
	if (!data) throw fixed(new Error(`node: no block ${number}`))
	return data.header.globalVariables.timestamp
}

async function walletFor(s: LiveSpec, node: Node) {
	assertQuietAztecLogs()
	const { registry, instance } = await registryInstance(s.registry, node)
	const wallet = await EmbeddedWallet.create(s.aztecNode, {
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

/** Refuses a start whose derived poster is not the registry's at the checkpointed tip: every tick would halt. */
async function assertPoster(posterAt: (at: Hex) => Promise<bigint>, node: Node, poster: bigint): Promise<void> {
	const { hash } = await checkpointedTip(node)
	if ((await posterAt(hash)) !== poster) throw fixed(new Error(`the registry's poster is not 0x${poster.toString(16)}`))
}

/** The live adapters over `s`; a failed start stops the wallet it created. */
export async function liveFrom(s: LiveSpec, log: Ports["log"]): Promise<Live> {
	const node = createAztecNodeClient(s.aztecNode)
	const { wallet, fee, registry } = await walletFor(s, node)
	try {
		const slot = new Fr(aspRootRegistryArtifact.storageLayout.poster?.slot ?? Fr.ZERO)
		const posterAt = async (at: Hex) => (await node.getPublicStorageAt({ hash: at } as never, registry.address, slot)).toBigInt()
		if (s.checkRoles) await assertPoster(posterAt, node, (await actorAccount(wallet, s.secrets.poster)).address.toBigInt())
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
			record: recordPort({ aztecNode: s.aztecNode, registry: s.registry, signal: s.signal }),
			poster: posterAt,
			selectL1: (aztecTime, maxNumber) => selectBlock(l1.blocks, s.tag, aztecTime, maxNumber),
			l1PublishBlock: (tip) => publishBlock(node, tip),
			aspRootAt: (e) => aspRootAt(l1, s.aspRegistry, e),
			aspRoot: s.aspRoot,
			aspLeaves: s.aspLeaves,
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
					new Fr(a.keepPrior),
				)
				// The wallet's send-then-wait, split at the hash: the same wait options, and the first poll one interval
				// after the send, as the wallet does it.
				const { txHash } = (await call.send({ ...send, wait: NO_WAIT } as never)) as unknown as { txHash: TxHash }
				sent()
				const receipt = await waitForTx(node, txHash, { ...send.wait, initialDelay: DefaultWaitOpts.interval })
				if (receipt.blockNumber === undefined) throw fixed(new Error("post_root: no block in its receipt"))
				const l2Block = Number(receipt.blockNumber)
				s.onPosted?.({ sequence: a.sequence, txHash: receipt.txHash.toString() as Hex, l2Block })
				return { inclusionTime: await blockTime(node, l2Block) }
			},
			log,
		}
		return {
			ports,
			self: actor.address.toBigInt(),
			poster: actor.address.toString() as Hex,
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
			tag: c.tag,
			store: join(c.dataDir as string, "pxe"),
			proverEnabled: false,
			gas: "ceiling",
			postTimeoutSec: 120,
			secrets: { poster: botSecret("poster", c.stackRunId) },
			aspRoot: () => fetchRoot(c.manifest.pool.aspApiUrl),
			aspLeaves: () => fetchLeaves(c.manifest.pool.aspApiUrl),
		},
		log,
	)
	if (live.poster !== expected.poster) throw fixed(new Error(`poster derivation mismatch: ${live.poster} != ${expected.poster}`))
	return { ...live, birthIntake: expected.birthIntake }
}
