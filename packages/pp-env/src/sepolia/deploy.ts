import { mkdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { maxUint256, type PublicClient } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { deployFixture, deployPool, enableAsset, ensureFixtures, mintTestToken } from "../env/deploy.ts"
import { checkedTool } from "../env/toolchain.ts"
import { verifiedCheckout } from "../env/verified.ts"
import type { PoolDeployment } from "../env/types.ts"
import { ACCESS_ABI, assertCanonicalPoseidon, hasPostman, POSTMAN_ROLE } from "./chain.ts"
import { verifyPoolCode } from "./code.ts"
import type { DeployPoolOnOptions, SepoliaPool } from "./types.ts"
import { journalTo, sepoliaClients, sepoliaWallet } from "./wallet.ts"

/**
 * Deploys the pinned pool to Sepolia through `DeployE2ELocal.runLocal()`, the path the local env
 * takes, with no state written by cheat code: the canonical Poseidon libraries must already be there.
 * The pool and the fixtures are built keyless and passed to `checkBuild` before the key is used. Then
 * grants `postman` the postman role, deploys the six-decimal test token, enables it and mints `mint`,
 * and checks every deployed contract's runtime code against the build.
 * @throws Error when `forge` is not an absolute path or not the pinned build, the fetched checkout changed since its fetch, either chain id is not 11155111, Poseidon's code is not canonical, forge would
 * recompile, `checkBuild` throws, any transaction fails, or a contract's code is not the build's; what
 * already landed stays
 */
export async function deployPoolOn(o: DeployPoolOnOptions): Promise<SepoliaPool> {
	// The caller names its forge exactly: a relative path would be read from this process's working directory.
	if (!isAbsolute(o.forge)) throw new Error(`forge must be an absolute path, not ${o.forge}`)
	// Whatever path the caller names, only a private copy of bytes that hash to the pin runs, the key's script included.
	const forge = await checkedTool("forge", [o.forge])
	// Before any read: the deploy script forge runs with the key is the fetched build's, not a pinned contract.
	const co = await verifiedCheckout()
	const log = o.log ?? (() => {})
	const client = await sepoliaClients(o)
	await assertCanonicalPoseidon(client, co)
	await ensureFixtures(forge)
	await mkdir(o.runDir, { recursive: true })
	const account = privateKeyToAccount(o.deployerKey)
	const before = await client.getBalance({ address: account.address })
	const journalPath = join(o.runDir, "send-path.jsonl")
	// One path for forge's sends and the wallet's after them: a lagging read endpoint cannot hand the
	// wallet a nonce forge already used, since the path floors the count and refuses a second hash at it.
	// Its sends after forge's carry no fee cap, so a fee spike cannot strand a pool forge deployed: the
	// deployer's balance bounds them.
	const { wallet, path } = sepoliaWallet({
		account,
		rpcUrl: o.rpcUrl,
		sendRpcUrl: o.sendRpcUrl,
		journal: journalTo(journalPath),
		feeCap: maxUint256,
	})
	try {
		const deployment = await deployPool({
			rpcUrl: o.rpcUrl,
			co,
			deployerKey: o.deployerKey,
			deployer: account.address,
			workDir: o.runDir,
			client,
			checkBuild: o.checkBuild,
			forge,
			// Sepolia runs a later fork than the pool's `prague`, which charges far more for state creation.
			skipSimulation: true,
			// forge 1.7.1 under `--skip-simulation` re-sends a failed send without its gas limit and waits forever
			// on a sent transaction the read endpoint never shows, so the relay owns every re-send and read.
			relay: { path, journalPath },
			...(o.scrub && { scrub: o.scrub }),
			...(o.fees && { fees: o.fees }),
		})
		log(`pool deployed: entrypoint ${deployment.entrypoint}, vault ${deployment.pool}, from block ${deployment.deployBlock}`)
		return await finish(o, client, wallet, deployment, before, log)
	} finally {
		path.close()
	}
}

async function finish(
	o: DeployPoolOnOptions,
	client: PublicClient,
	wallet: ReturnType<typeof sepoliaWallet>["wallet"],
	deployment: PoolDeployment,
	before: bigint,
	log: (line: string) => void,
): Promise<SepoliaPool> {
	// These four sends carry no fee caps on purpose: a fee spike must not strand a pool forge already
	// deployed, and the pool deployer's balance is their ceiling.
	if (o.postman !== undefined) {
		const hash = await wallet.writeContract({
			address: deployment.accessRouter,
			abi: ACCESS_ABI,
			functionName: "grantRole",
			args: [POSTMAN_ROLE, o.postman],
		})
		if ((await client.waitForTransactionReceipt({ hash })).status !== "success") throw new Error(`grantRole ${hash} reverted`)
		if (!(await hasPostman(client, deployment.accessRouter, o.postman)))
			throw new Error(`${o.postman} lacks the postman role after its grant`)
		log(`postman role granted to ${o.postman}`)
	}
	const asset = await deployFixture(wallet, client, "TestToken")
	await enableAsset(wallet, client, deployment.entrypoint, asset)
	await mintTestToken(wallet, client, asset, o.mint.to, o.mint.amount)
	log(`test token ${asset} enabled; ${o.mint.amount} minted to ${o.mint.to}`)
	await verifyPoolCode({ rpcUrl: o.rpcUrl, chainId: o.chainId, deployment: { ...deployment, asset } })
	log("every deployed contract's runtime code matches the build")
	return { deployment, asset, spentWei: before - (await client.getBalance({ address: wallet.account.address })) }
}
