// deploy <deployment file>
// Deploys the bridge generation onto the file's pool with entries paused: the L1 factory from the
// committed build, sent as the artifact checked against its pin, the hub, the labelled token and the ASP registry,
// proving on and the node's gas. On Sepolia its portals bind the file's standalone TEE registry (`tee`), held to its
// pins and the PCR0 HEAD's enclave/measurements.json records; it need hold no key yet.
// Writes the candidate `bridge` section, with the factory's creation transaction, to its run dir.
import { existsSync } from "node:fs"
import { join } from "node:path"
import { checkL1Rollup, deployBridgeGeneration, OpenRefusedError, readDeployJournal } from "@pp/bridge-core/deploy"
import { SANDBOX_ACTOR_SALT } from "@pp/bridge-core/sandbox"
import { journalTo } from "@pp/pp-env/send-log"
import { isAddressEqual } from "viem"
import { l1AddressOf, l2AddressOf } from "../accounts"
import { tokenClassProblem, treeHub } from "../class-pins"
import { deployBuild } from "../creation"
import { assertDeployable, GuardError, readKeys, teeRegistryFor } from "../guards"
import { RUN_KEYS } from "../keys"
import { committedPcr0 } from "../tee-pins"
import { checkOperator } from "../operator"
import { BRIDGE_FIELDS } from "../schema"
import { checkPool, VerifyError } from "../verify"
import { cliArgs, guardedFile, guardedOnChain, main, report, runDir, sendLogPath, writeCandidate } from "./common"
import { expectedRollupOf } from "./context"
import { sendReads } from "./keyed-send"
import { deployTransport, l1Chain, sendRpcOf } from "./wallet"

/** The L2 deploy and send waits on a public network, where proving and checkpoints take minutes. */
const L2_WAIT_SEC = 600

/** A read-only check's disagreement as the refusal `check`; a read that failed stays a failure. */
async function refusing(check: string, run: Promise<unknown>): Promise<void> {
	try {
		await run
	} catch (e) {
		if (e instanceof VerifyError) throw new GuardError(check, e.message)
		if (e instanceof OpenRefusedError) throw new GuardError(check, `${e.check}: ${e.detail}`)
		throw e
	}
}

await main(async () => {
	const { file, mode } = cliArgs(process.argv.slice(2), {})
	const checked = guardedFile(file, mode, ["expected", "pool"], true)
	// The file alone decides these, so they refuse before any chain read.
	const asp = assertDeployable(checked)
	const measured = mode.kind === "rehearse" ? undefined : committedPcr0()
	// The token comes from this tree's artifact, so a file naming another class fails every later check of it.
	const wrongClass = await tokenClassProblem(checked.expected.tokenClassId)
	if (wrongClass) throw new GuardError("class", wrongClass)
	const { d, l1 } = await guardedOnChain(checked, mode, true)
	await checkOperator(l1, d)
	// The factory creation code checked here is the code the deploy sends.
	const build = deployBuild(mode, process.env)
	if ("mismatch" in build) throw new GuardError("build", `the forge build is not the committed one: ${build.mismatch}`)
	// What verify-deployment holds this deploy to, read before any key rather than after the spend.
	await refusing("pool", checkPool(d, l1, report))
	const sends = sendReads(d)
	await refusing("rollup", checkL1Rollup(l1, expectedRollupOf(d)))
	// The factory binds the rollup the send endpoint's chain names, which a lagging read endpoint could still disagree with.
	if (sendRpcOf(d) !== d.network.l1Rpc) await refusing("rollup", checkL1Rollup(sends, expectedRollupOf(d)))
	// Read where the sends go, as the keyed tee commands do, so the binding is checked on the chain the factory lands on.
	const tee = await teeRegistryFor(mode, sends, d, measured)
	const { L1_DEPLOYER_KEY, L2_DEPLOYER_SECRET } = readKeys(RUN_KEYS.deploy, mode, { env: process.env }, l1AddressOf)
	const deployerKey = L1_DEPLOYER_KEY as `0x${string}`
	const l2Secret = L2_DEPLOYER_SECRET as `0x${string}`
	if (!isAddressEqual(l1AddressOf(deployerKey), d.expected.l1Deployer))
		throw new GuardError("account", `the L1 deployer key is not for the file's ${d.expected.l1Deployer}`)
	if (BigInt(await l2AddressOf(l2Secret)) !== BigInt(d.expected.l2Deployer))
		throw new GuardError("account", `the L2 deployer secret derives another account than the file's ${d.expected.l2Deployer}`)
	const dataDir = join(runDir(d, "deploy", mode), "data")
	const journalPath = join(dataDir, "journal.jsonl")
	if (existsSync(journalPath)) throw new GuardError("journal", `${journalPath} exists: a resumed deploy is the owner's call`)
	const u = await deployBridgeGeneration({
		l1Rpc: d.network.l1Rpc,
		wrapL1WalletTransport: deployTransport(d, journalTo(sendLogPath(d, "deploy", mode))),
		l1ChainFees: l1Chain(d).fees,
		aztecNode: d.network.aztecNode,
		chainId: d.network.l1ChainId,
		expectedRollup: expectedRollupOf(d),
		pool: { poolVault: d.pool.poolVault, asset: d.pool.asset },
		deployerKey,
		guardian: d.expected.guardian,
		registry: { poster: d.expected.botPoster, birthIntake: d.expected.birthIntake, ...asp },
		teeRegistry: tee.registry,
		teeKey: tee.keyRequired ? "required" : "optional",
		// Every exit needs the bound registry's co-signature, and its enclave signs only for a hub that holds that registry
		// and its recipient: the hub is checked, with the pair the bridge's pin records.
		hubTee: "checked",
		factoryBytecode: build.factory,
		dataDir,
		l2Deployer: { secret: l2Secret, salt: SANDBOX_ACTOR_SALT },
		proverEnabled: true,
		gasSettings: "node",
		l2WaitTimeoutSec: L2_WAIT_SEC,
	})
	try {
		const step = readDeployJournal(journalPath).find((s) => s.kind === "factory-deployed")
		const factoryTx = step && "txHash" in step ? step.txHash : undefined
		if (!factoryTx) throw new Error(`${journalPath} has no factory creation transaction`)
		const pinned = (await treeHub({ ...u.block, ...tee.pin })).address.toString()
		if (BigInt(pinned) !== BigInt(u.block.hub))
			throw new Error(`the deployed hub ${u.block.hub} is not ${pinned}, the hub of the pin the bridge records — STOP`)
		const path = writeCandidate(runDir(d, "deploy", mode), "bridge", { ...u.block, factoryTx, ...tee.pin }, BRIDGE_FIELDS)
		report("deployed", {
			factory: u.block.factory,
			portal: u.block.portal,
			hub: u.block.hub,
			factoryTx,
			candidate: path,
			teeRegistry: tee.registry,
			teeKey: tee.keyRequired ? "required" : "optional",
		})
		return 0
	} finally {
		await u.stop()
	}
})
