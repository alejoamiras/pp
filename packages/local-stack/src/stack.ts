import { rm } from "node:fs/promises"
import { join } from "node:path"
import { type BotHandle, localBotAccounts, startBot } from "@pp/asp-bot"
import { type StackManifest, serializeStackManifest } from "@pp/bridge-core"
import {
	builtFactoryBytecode,
	deployBridgeGeneration,
	type ExpectedBindings,
	openBridgeEntries,
	type StackBridgeBlock,
	type UnopenedBridge,
} from "@pp/bridge-core/deploy"
import { deployLocalTeeRegistry, localTeePin } from "@pp/bridge-core/local-tee"
import { anvilKey, LOCAL_ASP, type LocalNetwork, startLocalNetwork } from "@pp/bridge-core/sandbox"
import { startStackSigner } from "@pp/bridge-core/stack-signer"
import { type PoolEnv, startPoolEnv } from "@pp/pp-env"
import { type Address, createPublicClient, http, type PublicClient } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { BRIDGE_DEPLOYER_INDEX, POOL_DEPLOYER_INDEX } from "./accounts.ts"
import { ASP_RECORD_FILE, aspRecordWriter, localAspSigning } from "./asp-signing.ts"
import { refuseAttach } from "./attach.ts"
import { BeatPolicy, type ChainView, type L1Tx } from "./beat-policy.ts"
import { type Clocks, coverEthereumHead } from "./cover.ts"
import { type Heartbeat, startHeartbeat } from "./heartbeat.ts"
import { buildManifest } from "./manifest.ts"
import { installMulticall3 } from "./multicall3.ts"
import { nodeInfo, nodeRpc } from "./node-rpc.ts"
import { assertPrerequisites } from "./prerequisites.ts"
import { createRunDir, newRunId, RUNS_DIR, removeRunDir, writeAtomic } from "./run-dir.ts"
import { type Seeded, seedPool } from "./seed.ts"
import { plannedSteps, type StepName } from "./steps.ts"
import { Teardown } from "./teardown.ts"

export const STACK_CHAIN_ID = 31337
/** A tick only checks for owed beats and never ages the chain, so it can be short: a claim waits about two ticks. */
export const HEARTBEAT_MS = 2_000
/** The node answers a mine within a second; a beat open this long is logged as stuck. */
const LATE_BEAT_MS = 180_000
const STOP_WAIT_MS = 60_000
/** Covers the post's inclusion after its read; a local post lands about 150 s of chain time later. */
const BOT_INCLUSION_MARGIN_SEC = 300
export type { StepName } from "./steps.ts"

export type StartStackOptions = {
	/** Defaults to a fresh `stack-<pid>-<time>`; a chosen one must be unique on the host (see the README's teardown notes). */
	runId?: string
	/** Parent of the run directory; defaults to `~/.cache/pp/runs`. */
	runsDir?: string
	/** Default true. Off, no beat runs after the boot; the boot's own mines and a bot's posts still make blocks. */
	heartbeat?: boolean
	/**
	 * Default true. Off, the bridge gets no ASP registry and no bot runs, so no bot post adds
	 * blocks to a chain a caller counts.
	 */
	bot?: boolean
	/** Tick spacing; defaults to `HEARTBEAT_MS`. */
	heartbeatMs?: number
	/**
	 * Default false. On, the pool's mock ASP approves every deposit it can bind to its commitment, so a
	 * deposit made from the page needs no approval step. Off wherever a suite drives approvals itself.
	 */
	autoApprove?: boolean
	/**
	 * Checked between steps and by the bot while it starts; any other step already starting runs to its
	 * end first, since neither harness can be cancelled mid-start.
	 */
	signal?: AbortSignal
	/**
	 * Default off. On, the experimental local generation: before the bridge step the stand-in enclave starts behind a
	 * loopback HTTP front that answers `pageOrigin` only and registers, alone, on the enclave registry the generation then
	 * binds, and the manifest names it as `bridge.signer`. Its signer serves chain 31337 only.
	 */
	experimental?: { pageOrigin: string }
	/** Progress for the CLI; a throw aborts the boot. */
	onStep?: (s: { step: StepName; seconds: number }) => void | Promise<void>
}

export interface Stack {
	runId: string
	manifestPath: string
	manifest: StackManifest
	/** pp-env's handle, for in-process tests (createUser, deployStub). */
	pool: PoolEnv
	/** The demo's pool user and its separate Ethereum sender. */
	seeded: Seeded
	/**
	 * Idempotent; stops the heartbeat, withdraws the manifest, stops the bot, then the bridge's PXE,
	 * the pool and the network.
	 */
	stop(): Promise<void>
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw signal.reason ?? new Error("aborted")
}

/** The steps a boot has run, in order. */
type Ran = StepName[]

async function runStep<T>(o: StartStackOptions, ran: Ran, step: StepName, start: () => Promise<T>, register: (h: T) => void): Promise<T> {
	throwIfAborted(o.signal)
	const t0 = performance.now()
	const handle = await start()
	register(handle)
	ran.push(step)
	throwIfAborted(o.signal)
	await o.onStep?.({ step, seconds: (performance.now() - t0) / 1000 })
	throwIfAborted(o.signal)
	return handle
}

async function stopNetwork(net: LocalNetwork): Promise<void> {
	await net.stop()
	const left = net.leftovers()
	if (left.length) throw new Error(`network left behind: ${left.join("; ")}`)
}

/** The stack is ready once both halves still answer on the shared anvil. */
async function assertReady(client: PublicClient, nodeUrl: string, pool: PoolEnv, signal?: AbortSignal): Promise<void> {
	const info = await nodeInfo(nodeUrl, signal)
	if (info.l1ChainId !== STACK_CHAIN_ID) throw new Error(`node reports L1 chain ${info.l1ChainId}, not ${STACK_CHAIN_ID}`)
	const { accessRouter, keystore, aspRegistry, pool: poolVault, entrypoint, relay } = pool.deployment
	const contracts: Record<string, Address> = {
		rollup: info.l1ContractAddresses.rollupAddress,
		accessRouter,
		keystore,
		aspRegistry,
		poolVault,
		entrypoint,
		relay,
		asset: pool.asset,
	}
	const codeless = await Promise.all(
		Object.entries(contracts).map(async ([name, address]) => ((await client.getCode({ address })) ? undefined : `${name} ${address}`)),
	)
	const missing = codeless.filter((m) => m !== undefined)
	if (missing.length) throw new Error(`no code at ${missing.join(", ")}`)
	const health = new URL("/health", pool.asp.url)
	const asp = await fetch(health, { signal }).catch((err: unknown) => {
		throw new Error(`mock ASP at ${health} refused: ${err instanceof Error ? err.message : String(err)}`)
	})
	await asp.body?.cancel()
	if (!asp.ok) throw new Error(`mock ASP at ${health} answered HTTP ${asp.status}`)
}

type NodeTips = { checkpointed: { block: { number: number; hash: string } }; proven: { block: { number: number } } }
type BlockData = { header: { totalManaUsed: string; globalVariables: { timestamp: string } } }

/** viem's default transport timeout, so a stalled node read fails like a stalled L1 read and the next tick retries. */
const NODE_READ_MS = 10_000

function nodeReader(nodeUrl: string, signal?: AbortSignal) {
	return <T>(method: string, params: unknown[] = []) =>
		nodeRpc<T>(nodeUrl, method, params, AbortSignal.any([AbortSignal.timeout(NODE_READ_MS), ...(signal ? [signal] : [])]))
}

/** `signal` also cuts the node reads short; mining stays outside, since the node keeps a request the client gave up on. */
function chainView(client: PublicClient, nodeUrl: string, signal?: AbortSignal): ChainView {
	const read = nodeReader(nodeUrl, signal)
	return {
		l1Head: () => client.getBlockNumber({ cacheTime: 0 }),
		l1Hash: async (n) => (await client.getBlock({ blockNumber: n })).hash,
		l1Txs: async (n) =>
			(await client.getBlock({ blockNumber: n, includeTransactions: true })).transactions.map((t) => ({
				from: t.from.toLowerCase(),
				to: t.to?.toLowerCase() ?? null,
			})),
		aztecTips: async () => {
			const t = await read<NodeTips>("node_getChainTips")
			return { checkpointed: t.checkpointed.block, proven: t.proven.block.number }
		},
		// Every transaction spends mana, so an empty block is exactly one with none used.
		aztecHasTxs: async (n) => BigInt((await read<BlockData>("node_getBlockData", [n])).header.totalManaUsed) > 0n,
	}
}

function clocks(client: PublicClient, nodeUrl: string, signal?: AbortSignal): Clocks {
	const read = nodeReader(nodeUrl, signal)
	return {
		l1HeadTime: async () => (await client.getBlock({ blockTag: "latest" })).timestamp,
		aztecTipTime: async () => {
			const n = (await read<NodeTips>("node_getChainTips")).checkpointed.block.number
			return BigInt((await read<BlockData>("node_getBlockData", [n])).header.globalVariables.timestamp)
		},
	}
}

const mineBlock = (nodeUrl: string, signal?: AbortSignal) => nodeRpc<null>(nodeUrl, "aztecDebug_mineBlock", [], signal)

/**
 * The first beat is part of readiness, so a renamed debug method fails the boot. Its propose
 * transaction also names the node's sender and target, which the policy must not count as work.
 */
async function firstBeat(client: PublicClient, nodeUrl: string, signal?: AbortSignal): Promise<BeatPolicy> {
	const view = chainView(client, nodeUrl, signal)
	const tip = async () => (await view.aztecTips()).checkpointed.number
	const [head, before] = [await view.l1Head(), await tip()]
	await mineBlock(nodeUrl, signal)
	if ((await tip()) <= before) throw new Error("aztecDebug_mineBlock returned without a new checkpointed block")
	const txs = new Map<string, L1Tx>()
	for (let n = head + 1n, last = await view.l1Head(); n <= last; n++) for (const t of await view.l1Txs(n)) txs.set(`${t.from}>${t.to}`, t)
	const [nodeTx, ...others] = txs.values()
	if (!nodeTx || others.length)
		throw new Error(`the first beat's L1 transactions are [${[...txs.keys()].join(", ")}]; expected one propose`)
	const policy = new BeatPolicy(chainView(client, nodeUrl), nodeTx)
	await policy.start()
	return policy
}

function beatEvery(intervalMs: number, nodeUrl: string, policy: BeatPolicy): Heartbeat {
	return startHeartbeat({
		intervalMs,
		slowMs: LATE_BEAT_MS,
		stopWaitMs: STOP_WAIT_MS,
		log: (line) => console.warn(line),
		due: () => policy.due(),
		beat: (signal) => policy.beat(() => mineBlock(nodeUrl, signal)),
	})
}

/** Test seams on the real boot path; module-internal, never exported from the package. */
export type BootFaults = {
	/** Maps the expectations the bridge read-back checks, so a case can make it fail. */
	bridgeExpectations?: (e: ExpectedBindings) => ExpectedBindings
	/** Runs after the bridge read-back failed and before teardown. */
	onBridgeFailure?: (u: UnopenedBridge) => void | Promise<void>
	/** Runs after the seed and before the bot step; the heartbeat has not started. */
	beforeBot?: (b: { net: LocalNetwork; pool: PoolEnv }) => void | Promise<void>
}

type Booted = { runId: string; runDir: string; net: LocalNetwork; pool: PoolEnv }

/** The experimental generation's enclave registry, holding its signer's key alone, and that signer's front. */
type Signed = { teeRegistry: Address; url: string }

const bridgeChain = (b: Booted) => ({ l1Rpc: b.net.anvilUrl, aztecNode: b.net.nodeUrl, deployerKey: anvilKey(BRIDGE_DEPLOYER_INDEX) })

/**
 * Deploys the generation with entries paused, hands its PXE to the teardown the moment it exists,
 * and opens entries only after the read-back agrees. Blocks come from the orchestrator's own mine:
 * the heartbeat starts after the manifest.
 */
async function bridgeStep(
	o: StartStackOptions,
	faults: BootFaults,
	b: Booted,
	teardown: Teardown,
	signed: Signed | undefined,
): Promise<StackBridgeBlock> {
	const chain = bridgeChain(b)
	// Before the generation: it predicts its factory from this key's nonce, which these sends move.
	const teeRegistry = signed?.teeRegistry ?? (await deployLocalTeeRegistry(chain))
	const u = await deployBridgeGeneration({
		...chain,
		chainId: STACK_CHAIN_ID,
		pool: { poolVault: b.pool.deployment.pool, asset: b.pool.asset },
		teeRegistry,
		// A page seals S1s only to a signer, so only a signed stack's tokens take protected outputs under its link.
		hubTee: signed ? "checked" : "unchecked",
		factoryBytecode: builtFactoryBytecode(),
		forceBlock: async () => {
			await mineBlock(b.net.nodeUrl, o.signal)
		},
		dataDir: join(b.runDir, "bridge"),
		...(o.bot === false ? {} : { registry: { ...(await localBotAccounts(b.runId)), ...LOCAL_ASP } }),
	})
	teardown.push("bridge deployer", () => u.stop())
	try {
		const block = await openBridgeEntries(u, faults.bridgeExpectations?.(u.expected) ?? u.expected)
		return { ...block, ...localTeePin(teeRegistry), ...(signed ? { signer: { url: signed.url } } : {}) }
	} catch (err) {
		await faults.onBridgeFailure?.(u)
		throw err
	}
}

async function bootChains(o: StartStackOptions, ran: Ran, runId: string, teardown: Teardown): Promise<Booted> {
	const runDir = await createRunDir(o.runsDir ?? RUNS_DIR, runId)
	teardown.push("run dir", () => removeRunDir(runDir))
	const net = await runStep(
		o,
		ran,
		"network",
		// Checked with no await before the harness reads the same variables.
		() => {
			refuseAttach()
			return startLocalNetwork({ runId, signals: false })
		},
		(n) => teardown.push("network", () => stopNetwork(n)),
	)
	// Safe to write code here: this run started the anvil, and `refuseAttach` refused an attached endpoint.
	await installMulticall3(net.anvilUrl)
	console.log(`[stack] pool starting on ${net.anvilUrl}`)
	const pool = await runStep(
		o,
		ran,
		"pool",
		() =>
			startPoolEnv({
				rpcUrl: net.anvilUrl,
				deployerIndex: POOL_DEPLOYER_INDEX,
				runId: `${runId}-pool`,
				signals: false,
				autoApprove: o.autoApprove === true,
			}),
		(p) => teardown.push("pool", () => p.stop()),
	)
	return { runId, runDir, net, pool }
}

/**
 * The experimental generation's enclave registry, holding no dev enclave key, and its signer, registered there from the
 * bridge deployer's account and torn down by its own process group. Runs before the bridge step: a generation deploys
 * only onto a registry that already holds a key.
 */
async function signerStep(experimental: { pageOrigin: string }, b: Booted, teardown: Teardown): Promise<Signed> {
	const chain = bridgeChain(b)
	const teeRegistry = await deployLocalTeeRegistry(chain, { devEnclave: false })
	const signer = await startStackSigner({
		l1Rpc: chain.l1Rpc,
		aztecNode: chain.aztecNode,
		teeRegistry,
		account: privateKeyToAccount(chain.deployerKey),
		runId: `${b.runId}-signer`,
		origin: experimental.pageOrigin,
	})
	teardown.push("signer", () => signer.close())
	return { teeRegistry, url: signer.url }
}

/**
 * Resolves once the bot's first post has landed, so the manifest never names a bot that cannot post. The bot signs
 * each observation with the local ASP key, and the latest record lands in the run dir's `ASP_RECORD_FILE`.
 * The bot reads the ASP set at the newest Ethereum block not after the Aztec tip, and until the
 * heartbeat starts only this step and the bot's own transactions build blocks: so the tip first
 * covers the seed's last Ethereum write, or the bot could wait forever on a set it cannot see.
 */
async function botStep(o: StartStackOptions, b: Booted, bridge: StackBridgeBlock, client: PublicClient): Promise<BotHandle> {
	await coverEthereumHead(clocks(client, b.net.nodeUrl, o.signal), () => mineBlock(b.net.nodeUrl, o.signal))
	const asp = localAspSigning(await nodeInfo(b.net.nodeUrl, o.signal))
	return startBot(
		{
			manifest: {
				l1Rpc: b.net.anvilUrl,
				aztecNode: b.net.nodeUrl,
				pool: { aspRegistry: b.pool.deployment.aspRegistry, aspApiUrl: b.pool.asp.url },
			},
			registry: bridge.registry,
			tokens: [bridge.token],
			tag: "latest",
			stackRunId: b.runId,
			runId: `${b.runId}-bot`,
			dataDir: join(b.runDir, "bot"),
			inclusionMarginSec: BOT_INCLUSION_MARGIN_SEC,
			asp,
		},
		{
			removeDataOnStop: true,
			onSigned: aspRecordWriter(join(b.runDir, ASP_RECORD_FILE)),
			...(o.signal ? { signal: o.signal } : {}),
		},
	)
}

function manifestOf(b: Booted, bridge: StackBridgeBlock, bot: BotHandle | undefined): StackManifest {
	const { pool: poolVault, entrypoint, aspRegistry, keystore, deployBlock } = b.pool.deployment
	return buildManifest({
		chainId: STACK_CHAIN_ID,
		l1Rpc: b.net.anvilUrl,
		aztecNode: b.net.nodeUrl,
		pool: { poolVault, entrypoint, aspRegistry, keystore, deployBlock },
		asset: b.pool.asset,
		aspUrl: b.pool.asp.url,
		bridge,
		...(bot ? { bot: { url: bot.url, poster: bot.poster, birthIntake: bot.birthIntake, aspRecordFile: ASP_RECORD_FILE } } : {}),
	})
}

/** `startStack` with test seams; see `BootFaults`. */
export async function bootStack(o: StartStackOptions, faults: BootFaults): Promise<Stack> {
	assertPrerequisites()
	const runId = o.runId ?? newRunId()
	const teardown = new Teardown()
	const ran: Ran = []
	try {
		const b = await bootChains(o, ran, runId, teardown)
		const client = createPublicClient({ transport: http(b.net.anvilUrl), ccipRead: false })
		await assertReady(client, b.net.nodeUrl, b.pool, o.signal)
		const policy = o.heartbeat === false ? undefined : await firstBeat(client, b.net.nodeUrl, o.signal)
		const experimental = o.experimental
		const signed = experimental
			? await runStep(
					o,
					ran,
					"signer",
					() => signerStep(experimental, b, teardown),
					() => {},
				)
			: undefined
		const bridge = await runStep(
			o,
			ran,
			"bridge",
			() => bridgeStep(o, faults, b, teardown, signed),
			() => {},
		)
		const seeded = await runStep(
			o,
			ran,
			"seed",
			() => seedPool(b.pool),
			() => {},
		)
		await faults.beforeBot?.(b)
		const bot =
			o.bot === false
				? undefined
				: await runStep(
						o,
						ran,
						"bot",
						() => botStep(o, b, bridge, client),
						(h) => teardown.push("bot", () => h.stop()),
					)
		const manifest = manifestOf(b, bridge, bot)
		const manifestPath = join(b.runDir, "manifest.json")
		await runStep(
			o,
			ran,
			"manifest",
			() => writeAtomic(manifestPath, serializeStackManifest(manifest)),
			() => teardown.push("manifest", () => rm(manifestPath, { force: true })),
		)
		if (policy)
			await runStep(
				o,
				ran,
				"heartbeat",
				async () => beatEvery(o.heartbeatMs ?? HEARTBEAT_MS, b.net.nodeUrl, policy),
				(hb) => teardown.push("heartbeat", () => hb.stop()),
			)
		const planned = plannedSteps(o)
		if (ran.join() !== planned.join()) throw new Error(`the boot ran ${ran.join(", ")}, not ${planned.join(", ")}`)
		return { runId, manifestPath, manifest, pool: b.pool, seeded, stop: () => teardown.run() }
	} catch (err) {
		await teardown.run().catch((e: unknown) => console.warn(`[stack] ${runId}: teardown after a failed boot also failed`, e))
		throw err
	}
}

/**
 * Boots one anvil carrying both the Aztec local network and the pool, opens the bridge, seeds the
 * demo user, starts the ASP bot on the bridge's registry, writes the manifest once the stack is
 * ready, and keeps blocks coming while work waits on them. Anything started is torn down again
 * when a later step fails or `signal` aborts between steps.
 * @throws Error naming `bun run demo:prepare`, before anything starts, when pp-env's checkout or
 *   the forge artifacts are missing
 * @throws AttachRefused when `SANDBOX_L1_RPC` or `SANDBOX_NODE_URL` is set.
 */
export function startStack(o: StartStackOptions = {}): Promise<Stack> {
	return bootStack(o, {})
}
