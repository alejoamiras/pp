/**
 * `deploy` on a file made as a new generation's is: the newest own file in the checkout's deployments folder whose
 * token class this tree does not build, its bridge and tee dropped, under the case's network, pool and roles, its
 * token class kept. Every other rehearsal writes its file from this tree's class ids, so only this case can show the
 * class check firing. The CLI must refuse there with no node read, no key read, no transaction and no run directory;
 * that no L1 read comes first is `cli-deploy.test.ts`'s to show.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { claimPort } from "@pp/run-isolation/ports"
import { killGroup } from "@pp/run-isolation/process"
import type { Hex } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { treeTokenClassId } from "../class-pins"
import { generateKey } from "../keyfile"
import { parseDeployment, serializeDeployment, type TestnetDeployment } from "../schema"
import { startLocalAnvil } from "./local-chain"
import { startNodeStub } from "./node-stub"
import { type CaseCtx, check, DEPLOYER_KEY, fixtureFile, writeCaseManifest } from "./pause-stage"
import { ended, startCli } from "./runner"

const DEPLOYMENTS = fileURLToPath(new URL("../../deployments/", import.meta.url))

/** The own file of the highest generation in the deployments folder whose token class is not `tree`. */
function newestOlderOwnFile(tree: string): { name: string; d: TestnetDeployment } {
	const own = readdirSync(DEPLOYMENTS)
		.filter((f) => /^testnet-own(-g\d+)?\.json$/.test(f))
		.map((name) => ({ name, d: parseDeployment(JSON.parse(readFileSync(join(DEPLOYMENTS, name), "utf8"))) }))
		.filter(({ d }) => d.expected && BigInt(d.expected.tokenClassId) !== BigInt(tree))
		.sort((a, b) => (b.d.generation ?? 1) - (a.d.generation ?? 1))
	const newest = own[0]
	if (!newest) throw new Error("no own file in the deployments folder names a token class other than this tree's")
	return newest
}

export async function olderClass(c: CaseCtx): Promise<string[]> {
	const chain = await startLocalAnvil({ runId: c.runId, service: `${c.name}-anvil`, dir: c.dir, cleanup: c.cleanup })
	const node = await startNodeStub(
		await claimPort(c.runId, `${c.name}-node`),
		fixtureFile({ l1Rpc: chain.url, aztecNode: chain.url }).network,
	)
	c.cleanup.push(() => node.close())
	const tree = await treeTokenClassId()
	const { name, d: older } = newestOlderOwnFile(tree)
	const fixture = fixtureFile({ l1Rpc: chain.url, aztecNode: node.url, pool: true })
	const { bridge: _bridge, tee: _tee, ...kept } = older
	const kind = older.expected?.tokenClassId as Hex
	const d: TestnetDeployment = {
		...kept,
		network: fixture.network,
		pool: fixture.pool,
		expected: { ...fixture.expected!, tokenClassId: kind },
	}
	const file = join(c.dir, `${c.name}.json`)
	writeFileSync(file, serializeDeployment(d))
	const manifest = writeCaseManifest(c, d)
	const deployer = privateKeyToAccount(DEPLOYER_KEY).address
	const runRoot = join(c.dir, "runs")
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: homedir(),
		PP_TESTNET_RUN_ROOT: runRoot,
		PP_REHEARSE_L1_DEPLOYER_KEY: DEPLOYER_KEY,
		PP_REHEARSE_L2_DEPLOYER_SECRET: generateKey("l2"),
	}
	const before = {
		block: await chain.rpc<Hex>("eth_blockNumber"),
		nonce: await chain.rpc<Hex>("eth_getTransactionCount", [deployer, "latest"]),
	}
	const logFile = join(c.dir, "deploy.log")
	const t0 = performance.now()
	const child = startCli("deploy", [file, "--rehearse", manifest], env, logFile)
	c.cleanup.push(async () => void (await killGroup(child)))
	const r = await ended(child, logFile, 120_000)
	const ms = Math.round(performance.now() - t0)
	const refusal = `refused: class: expected.tokenClassId ${kind} is not this tree's LabelledToken class ${tree}, the class deploy creates`
	check(
		r.code === 2 && r.out.includes(refusal),
		`deploy over ${name}'s token class: expected exit 2 at the class check, got exit ${r.code}\n${r.out.trim()}`,
	)
	check(!r.out.includes("(after the key read)"), "deploy read its keys before refusing")
	check((await chain.rpc<Hex>("eth_blockNumber")) === before.block, "a block was mined while deploy ran")
	check((await chain.rpc<Hex>("eth_getTransactionCount", [deployer, "pending"])) === before.nonce, "the deployer signed")
	check(!existsSync(runRoot), "deploy wrote a run directory")
	check(node.calls.length === 0, `deploy asked the node ${node.calls.join(", ")}`)
	return [
		`a file from ${name}, its token class ${kind} kept, over the case's network, pool and roles`,
		`deploy: exit 2 at its class check in ${ms} ms, naming this tree's class ${tree}; no node read, no key read, no block, no deployer nonce, no run directory`,
	]
}
