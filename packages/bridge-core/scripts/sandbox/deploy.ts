/** Deploys one bridge generation onto a running local network and writes the run's artifacts. */
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { Address } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import type { L1Ctx } from "../l1-ctx"
import type { ManifestV2 } from "../../src/manifest-v2"
import { type DeployJournal, openDeployJournal, writeCandidateAtomically } from "../deploy-manifest"
import { deployLocalTeeRegistry } from "../deploy/local-tee"
import { deployGeneration, preCreateToken, recordedTeeRegistry } from "../generation"
import { builtFactoryBytecode } from "../script-artifacts"
import { createL1Clients, stopwatch } from "../script-bootstrap"
import { ensureSandboxAspRegistry } from "./asp-registry"
import { anvilKey, CHAIN_ID, HARNESS_INDEX, HARNESS_KEY, lc, SANDBOX_POOL, sandboxChain } from "./constants"
import { ensureForgeArtifacts } from "./forge"
import type { SandboxClients, SandboxHandle } from "./handle"
import { deployL1Fixtures } from "./l1"
import { type Actor, connectL2, createActor, l2CtxFor, SANDBOX_ACTOR_SALT, SANDBOX_ACTOR_SECRET } from "./l2"
import { buildManifest, writeArtifacts } from "./manifest"

export interface DeployedSandbox {
	clients: SandboxClients
	manifest: ManifestV2
	handle: SandboxHandle
	actor: Actor
}

export interface DeployOptions {
	/** Where `manifest.json` / `handle.json` land (and the deploy journal). */
	artifactsDir: string
	/** How many anvil actor keys (indices 1..n) the handle lists for browser spec files. */
	actorKeys?: number
	mins?: () => string
}

/**
 * The registry a journalled prediction binds; otherwise a fresh one, deployed from the harness key before the
 * factory's address is predicted from that key's nonce.
 * @throws Error before deploying a registry when the journal predicts a factory but names none for it
 */
async function sandboxTeeRegistry(net: { anvilUrl: string; nodeUrl: string }, journal: DeployJournal): Promise<Address> {
	return (
		recordedTeeRegistry(journal) ??
		(await deployLocalTeeRegistry({ l1Rpc: net.anvilUrl, aztecNode: net.nodeUrl, deployerKey: HARNESS_KEY }))
	)
}

export async function deployEverything(net: { anvilUrl: string; nodeUrl: string }, opts: DeployOptions): Promise<DeployedSandbox> {
	const mins = opts.mins ?? stopwatch()
	ensureForgeArtifacts()
	const chain = sandboxChain(net.anvilUrl)
	const actorKeyCount = opts.actorKeys ?? 12
	if (actorKeyCount >= HARNESS_INDEX) {
		throw new Error(`actorKeys must stay below ${HARNESS_INDEX} (anvil indices 1..${HARNESS_INDEX - 1}); got ${actorKeyCount}`)
	}
	const account = privateKeyToAccount(HARNESS_KEY)
	const second = privateKeyToAccount(anvilKey(1))
	const l1: L1Ctx = { ...createL1Clients({ chain, rpcUrl: net.anvilUrl, account }), account }
	const l1b: L1Ctx = { ...createL1Clients({ chain, rpcUrl: net.anvilUrl, account: second }), account: second }

	const l2base = await connectL2(net.nodeUrl)
	const actor = await createActor(l2base.wallet, l2base.node, l2base.fee, SANDBOX_ACTOR_SECRET, SANDBOX_ACTOR_SALT)
	const l2 = l2CtxFor(l2base, actor.address)
	const info = await l2.node.getNodeInfo()
	const registry = lc(info.l1ContractAddresses.registryAddress.toString())
	console.log(`  node L1 registry ${registry}`)
	const deployment = await deployL1Fixtures(l1, { registry })

	mkdirSync(opts.artifactsDir, { recursive: true })
	// Keyed by the L1 genesis hash — anvil stamps its boot time into genesis, so a freshly booted
	// chain gets a fresh journal (its predecessor's addresses exist nowhere) while re-attaching to a
	// kept one resumes that history. The rollup address is NOT an identity: a fresh boot replays the
	// same deployer nonces and lands the rollup at the same address every time.
	const genesis = await l1.pub.getBlock({ blockNumber: 0n })
	const journal = openDeployJournal(join(opts.artifactsDir, `journal-${genesis.hash.slice(2, 18)}.jsonl`), {
		l1ChainId: CHAIN_ID,
		rollupVersion: Number(info.rollupVersion),
		deployer: lc(l1.account.address),
		registry,
	})
	console.log(`\n=== generation (${mins()}) ===`)
	const teeRegistry = await sandboxTeeRegistry(net, journal)
	const gen = await deployGeneration(
		l1,
		l2,
		{
			registry,
			pool: SANDBOX_POOL,
			guardianL1: l1.account.address,
			aspRegistry: await ensureSandboxAspRegistry(l2),
			teeRegistry,
			// No sandbox page seals an S1, so its claims and sends must reach their recipients' discovery without one.
			hubTee: "unchecked",
			factoryBytecode: builtFactoryBytecode(),
		},
		journal,
	)

	console.log(`\n=== tokens (${mins()}) ===`)
	const tokens = [
		await preCreateToken(l1, l2, gen, deployment.tokens.usdc, journal, { maxWholePerTx: 1_000_000 }),
		await preCreateToken(l1, l2, gen, deployment.tokens.usdt, journal, { maxWholePerTx: 1_000_000 }),
		await preCreateToken(l1, l2, gen, deployment.tokens.pxo, journal, { register: false, maxWholePerTx: 1_000_000 }),
	]
	const manifest = buildManifest(gen, tokens, Number(info.rollupVersion))
	const manifestPath = join(opts.artifactsDir, "manifest.json")
	writeCandidateAtomically(manifestPath, manifest)
	journal.append({ kind: "candidate-written", path: manifestPath })

	const handle: SandboxHandle = {
		anvilUrl: net.anvilUrl,
		nodeUrl: net.nodeUrl,
		l1ChainId: CHAIN_ID,
		rollupVersion: Number(info.rollupVersion),
		walletChainId: manifest.walletChainId,
		artifactsDir: opts.artifactsDir,
		// Keys 1..N of anvil's mnemonic: funded, below the harness's own index, and never the node's index 0.
		l1: { deployerKey: HARNESS_KEY, actorKeys: Array.from({ length: actorKeyCount }, (_, i) => anvilKey(i + 1)) },
		l2: { relayer: l2base.relayer.toString(), actorSecret: SANDBOX_ACTOR_SECRET, actorSalt: SANDBOX_ACTOR_SALT.toString() },
		deployment,
	}
	writeArtifacts(opts.artifactsDir, { manifest, handle })
	console.log(`\nwrote ${manifestPath} (${mins()})`)

	const clients: SandboxClients = { handle, l1, l1b, l2: l2base, deployment, mins }
	return { clients, manifest, handle, actor }
}
