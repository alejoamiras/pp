import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, rm, rmdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { MockAspHttpServer } from "#ppv2/mock-asp"
import { EvmAspRootPublisher, EvmDeploymentSnapshotSource } from "#ppv2/mock-asp/evm"
import { type Address, createPublicClient, createWalletClient, type Hex, http, type PublicClient, toHex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { foundry } from "viem/chains"
import { createPoolUser } from "../client/pool.ts"
import type { ClientConfig, LocalWallet } from "../client/types.ts"
import { createLabels } from "../sepolia/labels.ts"
import { readyAutoPostman, startAutoApprover } from "./auto-approve.ts"
import { checkout } from "./checkout.ts"
import { deployFixture, deployPool, enableAsset, ensureFixtures, installPoseidon, mintTestToken } from "./deploy.ts"
import { verifyFetched } from "./fetch/index.ts"
import { anvilKey, attachAnvil, CHAIN_ID, DEPLOYER_INDEX, startAnvil } from "./harness/anvil.ts"
import { claimPort, releasePorts } from "@pp/run-isolation/ports"
import { CleanupStack } from "@pp/run-isolation/process"
import type { PoolDeployment, PoolEnv, StartPoolEnvOptions } from "./types.ts"
import { submitViaStub } from "./stub.ts"
import { stopAsp } from "./asp.ts"
import { RUN_ID } from "./run-id.ts"

export type { LocalChainId, PoolDeployment, PoolEnv, StartPoolEnvOptions } from "./types.ts"

export const RUNS_DIR = join(homedir(), ".cache/pp/pp-env/runs")

export function localClients(rpcUrl: string, key: Hex): { client: PublicClient; wallet: LocalWallet } {
	const chain = { ...foundry, rpcUrls: { default: { http: [rpcUrl] } } }
	const transport = http(rpcUrl)
	const client = createPublicClient({ chain, transport, pollingInterval: 100, ccipRead: false }) as PublicClient
	const wallet = createWalletClient({ chain, transport, account: privateKeyToAccount(key), ccipRead: false })
	return { client, wallet }
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0)
		return true
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM"
	}
}

/**
 * Two environments sharing a run ID would tear down each other's ports and files, so the run
 * directory is created exclusively and an existing one is never taken over: deciding that its
 * owner is gone would race another process deciding the same.
 */
function reserveRunDir(runId: string, runDir: string): void {
	mkdirSync(RUNS_DIR, { recursive: true })
	try {
		mkdirSync(runDir)
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
		const owner = Number.parseInt(existsSync(join(runDir, "owner")) ? readFileSync(join(runDir, "owner"), "utf8") : "", 10)
		const by = Number.isInteger(owner) ? (alive(owner) ? `process ${owner}` : `process ${owner}, which has exited`) : "an earlier run"
		throw new Error(`runId ${runId} is in use by ${by}: pick another, or remove ${runDir} if nothing uses it`)
	}
	writeFileSync(join(runDir, "owner"), String(process.pid))
}

type LocalAspInputs = {
	autoApprove: boolean
	runId: string
	rpcUrl: string
	client: PublicClient
	deployer: LocalWallet
	deployerKey: Hex
	deployerIndex: number
	deployment: PoolDeployment
	asset: Address
	cleanup: CleanupStack
}

/**
 * The mock ASP, posting as the deployer; with `autoApprove`, posting as its own postman, serving a labels
 * key this env holds, and with a scanner that `cleanup` stops before the ASP.
 */
async function startLocalAsp(o: LocalAspInputs): Promise<MockAspHttpServer> {
	const { rpcUrl, client, deployment } = o
	const postmanKey = o.autoApprove
		? await readyAutoPostman({
				deployerIndex: o.deployerIndex,
				rpcUrl,
				client,
				deployer: o.deployer,
				accessRouter: deployment.accessRouter,
			})
		: o.deployerKey
	const labels = o.autoApprove ? await createLabels(postmanKey) : undefined
	const asp = await MockAspHttpServer.start({
		scope: { chainId: CHAIN_ID, entrypoint: deployment.entrypoint },
		publisher: new EvmAspRootPublisher({
			rpcUrl,
			chainId: CHAIN_ID,
			aspRegistryAddress: deployment.aspRegistry,
			signer: { kind: "privateKey", privateKey: postmanKey },
		}),
		eventSource: new EvmDeploymentSnapshotSource({ chainId: CHAIN_ID, deploymentBlock: deployment.deployBlock }),
		host: "127.0.0.1",
		port: await claimPort(o.runId, "pp-env-asp"),
		...(labels && { publicKey: labels.publicKey }),
	})
	o.cleanup.push(() => stopAsp(asp))
	if (labels) {
		const approver = startAutoApprover({
			client,
			labels,
			deployment,
			asset: o.asset,
			approveLabel: (label) => asp.approveLabel(toHex(label)),
			log: (line) => console.log(`[pp-env] ${o.runId}: ${line}`),
		})
		o.cleanup.push(() => approver.stop())
	}
	return asp
}

/** Brings up the pool on a local anvil; anything started is torn down again if a later step fails. */
export async function startPoolEnv(o: StartPoolEnvOptions = {}): Promise<PoolEnv> {
	const runId = o.runId ?? `pp-env-${process.pid}-${randomBytes(3).toString("hex")}`
	if (!RUN_ID.test(runId)) throw new Error(`runId ${JSON.stringify(runId)} must match ${RUN_ID}`)
	const runDir = join(RUNS_DIR, runId)
	const forgeDir = join(runDir, "forge")
	reserveRunDir(runId, runDir)
	const cleanup = new CleanupStack({ signals: o.signals })
	cleanup.push(async () => {
		await rm(forgeDir, { recursive: true, force: true })
		await rm(join(runDir, "owner"), { force: true })
		// Kept when a caller left files in it, such as measurements.
		await rmdir(runDir).catch(() => {})
	})
	cleanup.push(() => releasePorts(runId))
	try {
		const co = checkout()
		await verifyFetched(co.target)
		await mkdir(forgeDir)
		await ensureFixtures()
		const rpcUrl = o.rpcUrl ? await attachAnvil(o.rpcUrl) : await startAnvil(runId, cleanup)
		const deployerIndex = o.deployerIndex ?? DEPLOYER_INDEX
		const deployerKey = anvilKey(deployerIndex)
		const { client, wallet } = localClients(rpcUrl, deployerKey)
		const deployer = wallet.account.address
		await installPoseidon(rpcUrl, co)
		const deployment = await deployPool({ rpcUrl, co, deployerKey, deployer, workDir: forgeDir, client })
		const asset = await deployFixture(wallet, client, "TestToken")
		await enableAsset(wallet, client, deployment.entrypoint, asset)
		const autoApprove = o.autoApprove === true
		const asp = await startLocalAsp({
			autoApprove,
			runId,
			rpcUrl,
			client,
			deployer: wallet,
			deployerKey,
			deployerIndex,
			deployment,
			asset,
			cleanup,
		})
		const { pool, entrypoint, keystore, aspRegistry, deployBlock } = deployment
		const clientConfig: ClientConfig = {
			rpcUrl,
			chainId: CHAIN_ID,
			deployment: { pool, entrypoint, keystore, aspRegistry, deployBlock },
			aspUrl: asp.url,
			circuitsDir: co.circuits,
		}
		const walletAt = (index: number) => localClients(rpcUrl, anvilKey(index)).wallet
		return {
			runId,
			rpcUrl,
			chainId: CHAIN_ID,
			deployment,
			asset,
			deployerIndex,
			asp: {
				url: asp.url,
				approveLabel: async (label) => BigInt((await asp.approveLabel(toHex(label))).root),
			},
			clientConfig,
			createUser: ({ accountIndex, signature }) => createPoolUser(clientConfig, { wallet: walletAt(accountIndex), signature }),
			mint: (to, amount) => mintTestToken(wallet, client, asset, to, amount),
			deployStub: () => deployFixture(wallet, client, "StubProcessor", [deployment.pool, asset]),
			submitViaStub: (stub, spend, fromIndex) => submitViaStub(walletAt(fromIndex), client, stub, spend),
			stop: () => cleanup.run(),
		}
	} catch (err) {
		await cleanup.run().catch((e) => console.warn(`[pp-env] ${runId}: cleanup after a failed start also failed`, e))
		throw err
	}
}
