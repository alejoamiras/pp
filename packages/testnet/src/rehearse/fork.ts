/**
 * Rehearsal part 1, on an anvil fork of Sepolia this run owns: `keys` into a scratch home, `fund`,
 * `deploy-pool`, `verify-deployment --pool-only`, the mock ASP for both owners (`asp --owner` twice),
 * `seed`, `seed --recipient` and `seed --demo`, all through the real CLIs with every guard; then each L1
 * key's gas against its budget.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node"
import { sepoliaPoolUser } from "@pp/pp-env/sepolia"
import { claimPort, releaseNamed, releasePorts } from "@pp/run-isolation/ports"
import { CleanupStack, killGroup, type OwnedChild } from "@pp/run-isolation/process"
import { startForkAnvil } from "@pp/sepolia-fork/anvil"
import { type Address, createPublicClient, createWalletClient, type Hex, http, numberToHex, parseAbi, parseEther } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { sepolia } from "viem/chains"
import type { FundedRole } from "../funding"
import { generateKey, KEY_NAMES, keyFilePath, loadKeys } from "../keyfile"
import { SEPOLIA } from "../network"
import { configuredTarget, generationName, parseDeployment, type TestnetDeployment } from "../schema"
import { journalPath } from "../sponsor"
import { forkReads } from "./fork-client"
import { FORK_STEPS, stepsOf } from "./steps"
import { budgetCheck, gasBySender } from "./gas"
import { type Event, listeningPorts, runCli, startCli, untilEvent } from "./runner"
import { assertNoKeyIn, expectedOf, filesUnder, loadScratch, must, promote, type Scratch, writeScratch } from "./scratch"

const OWN = fileURLToPath(new URL("../../deployments/testnet-own.json", import.meta.url))
const MINT_ABI = parseAbi(["function mint(address to, uint256 amount)"])

export type ForkResult = {
	block: bigint
	gas: Partial<Record<FundedRole, bigint>>
	debit: bigint
	poolSpentWei: bigint
	steps: string[]
}

/** `forkUrl` is where the CLIs read, and the fork flag's value; `sendUrl` where they send. */
export type Ctx = Scratch & { dir: string; forkUrl: string; sendUrl: string }

/** `keys` in the scratch home, then the scratch file with every address in `expected` and a free ASP port. */
export async function scratchFile(c: Ctx, scratchHome: string, runId: string): Promise<Record<string, string>> {
	const keys = await runCli("keys", [], { ...c.env, HOME: scratchHome })
	if (keys.code !== 0) throw new Error(`keys exited ${keys.code}:\n${keys.out.trim()}`)
	c.outputs.push(keys.out)
	const addresses = Object.fromEntries(keys.events.map((e) => [e.name as string, e.address as string]))
	// Claimed then released at once: the asp command claims the row itself, under its own run id.
	const aspPort = await claimPort(runId, "rehearse-asp")
	await releaseNamed([{ port: aspPort, service: "rehearse-asp", owner: runId }])
	const own = parseDeployment(JSON.parse(readFileSync(OWN, "utf8")))
	// The committed amounts, so the fork moves what the live run will.
	if (!own.expected) throw new Error(`${OWN} has no expected section; commit it from \`addresses\` first`)
	writeScratch(c, {
		// The fork deploys its own pool and bridge, whatever sections the live file already holds.
		...configuredTarget(own),
		// Never the live send endpoint, which would carry a fork-signed transaction to Sepolia.
		network: { ...own.network, l1Rpc: c.forkUrl, l1SendRpc: c.sendUrl, aspPort },
		expected: expectedOf(addresses, own.expected.amounts),
	})
	return addresses
}

/** No CLI's output, `keys`' included, and none of `files` holds a value of any key in the scratch key file. */
export function assertNoKeyLeft(c: Scratch, home: string, files: readonly string[]): void {
	const keys = loadKeys(KEY_NAMES, keyFilePath(home))
	assertNoKeyIn([...c.outputs, ...files.map((f) => readFileSync(f, "utf8"))], Object.values(keys))
	c.log(`[${c.tag}] no key value in ${c.outputs.length} outputs and ${files.length} files`)
}

/** The mock ASP up, answering reads only and listening on its one port. */
async function startAsp(c: Ctx, cleanup: CleanupStack): Promise<{ asp: OwnedChild; url: string; logFile: string }> {
	const d = loadScratch(c)
	const logFile = join(c.dir, "asp.log")
	const owners = [d.expected?.canaryOwner, d.expected?.demoOwner].flatMap((o) => ["--owner", o as string])
	const asp = startCli("asp", [c.file, ...owners, "--rehearse-fork", c.forkUrl], c.env, logFile)
	cleanup.push(async () => void (await killGroup(asp)))
	const url = (await untilEvent(logFile, "asp-ready", asp, 300_000)).url as string
	const admin = await fetch(`${url}/admin/approve-label`, { method: "POST", body: '{"label":"0x01"}' })
	if (admin.status !== 404) throw new Error(`POST /admin/approve-label answered ${admin.status}, not 404`)
	const ports = listeningPorts(asp.child.pid as number)
	if (ports.join() !== String(d.network.aspPort)) throw new Error(`the asp group listens on ${ports.join(", ")}`)
	c.log(`[fork] asp ready on its one port; POST /admin answers 404`)
	return { asp, url, logFile }
}

/** A depositor the ASP must not approve, holding minted test tokens, registered so it can also receive. */
async function stranger(c: Ctx) {
	const key = generateKey("l1")
	const d = loadScratch(c)
	const pool = d.pool as NonNullable<TestnetDeployment["pool"]>
	const note = (d.expected as NonNullable<TestnetDeployment["expected"]>).amounts.note
	const client = forkReads(c.forkUrl)
	const account = privateKeyToAccount(key)
	await client.request({ method: "anvil_setBalance", params: [account.address, numberToHex(parseEther("1"))] } as never)
	const chain = { ...sepolia, rpcUrls: { default: { http: [c.forkUrl] } } }
	const wallet = createWalletClient({ account, chain, transport: http(c.forkUrl), ccipRead: false })
	const hash = await wallet.writeContract({
		address: pool.asset,
		abi: MINT_ABI,
		functionName: "mint",
		args: [account.address, 10n * note],
	})
	await client.waitForTransactionReceipt({ hash })
	const deployment = {
		pool: pool.poolVault,
		entrypoint: pool.entrypoint,
		keystore: pool.keystore,
		aspRegistry: pool.aspRegistry,
		deployBlock: BigInt(pool.deployBlock),
	}
	const user = await sepoliaPoolUser({
		rpcUrl: c.forkUrl,
		sendRpcUrl: c.sendUrl,
		chainId: SEPOLIA,
		deployment,
		aspUrl: pool.aspApiUrl,
		key: key as Hex,
	})
	await user.registerKeystore()
	return { user, asset: pool.asset, note }
}

/** Polls the ASP's leaves until `n` labels are in the set. */
async function untilLeaves(url: string, n: number, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const { leaves } = (await (await fetch(`${url}/association-set/leaves`)).json()) as { leaves: string[] }
		if (leaves.length === n) return
		if (leaves.length > n) throw new Error(`the ASP approved ${leaves.length} labels, expected ${n}`)
		if (Date.now() > deadline) throw new Error(`the ASP had ${leaves.length} of ${n} labels after ${timeoutMs} ms`)
		await new Promise((r) => setTimeout(r, 1_000))
	}
}

async function approvals(c: Ctx, url: string): Promise<bigint> {
	const seeded = await must(c, "seed", [c.file])
	const debit = BigInt(seeded.find((e) => e.event === "seeded")?.debit as string)
	const other = await stranger(c)
	const own = await other.user.deposit({ asset: other.asset, value: other.note })
	await must(c, "seed", [c.file, "--recipient", other.user.address])
	await untilLeaves(url, 2, 300_000)
	await other.user.sync()
	const notes = other.user.notes()
	const pending = notes.find((n) => n.label === own.label)?.status
	const received = notes.find((n) => n.label !== own.label)?.status
	if (pending !== "PENDING" || received !== "ACTIVE")
		throw new Error(`the stranger's own note is ${pending} and its received note ${received}; expected PENDING and ACTIVE`)
	c.log("[fork] the owner's deposit and its deposit for a registered recipient approved; the stranger's own stays pending")
	return debit
}

/** `seed --demo`: the demo owner registers itself, then the canary owner's deposit for it is approved. */
async function demoDeposit(c: Ctx, url: string): Promise<void> {
	const demoOwner = loadScratch(c).expected?.demoOwner as string
	const seeded = (await must(c, "seed", [c.file, "--demo"])).find((e) => e.event === "seeded")
	if (String(seeded?.recipient).toLowerCase() !== demoOwner.toLowerCase())
		throw new Error(`seed --demo deposited for ${String(seeded?.recipient)}, not the demo owner ${demoOwner}`)
	await untilLeaves(url, 3, 300_000)
	c.log("[fork] the deposit for the demo owner approved")
}

/** What {@link onFork} hands its body: the fork at a finalized block, and the CLIs' environment. */
export type OnFork = {
	runId: string
	dir: string
	block: bigint
	fork: Awaited<ReturnType<typeof startForkAnvil>>
	env: NodeJS.ProcessEnv
	cleanup: CleanupStack
}

/**
 * The environment a fork part runs its CLIs in: PATH, HOME, its scratch home and run root, and PP_FORGE
 * when set. pp-env takes forge from PP_FORGE, else from ~/.cache/pp/tools, never from PATH, and a CI
 * runner's pinned forge is on PATH and in PP_FORGE only.
 */
export function cliEnv(dir: string, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return {
		PATH: from.PATH,
		HOME: homedir(),
		PP_TESTNET_SCRATCH_HOME: join(dir, "home"),
		PP_TESTNET_RUN_ROOT: join(dir, "runs"),
		...(from.PP_FORGE === undefined ? {} : { PP_FORGE: from.PP_FORGE }),
	}
}

/** The fee asset handler the live node names: a fork has no node, so `fund-sponsor` takes it from argv and checks it on chain. */
async function liveFeeAssetHandler(): Promise<string> {
	const own = parseDeployment(JSON.parse(readFileSync(OWN, "utf8")))
	const handler = (await createAztecNodeClient(own.network.aztecNode).getNodeInfo()).l1ContractAddresses.feeAssetHandlerAddress
	if (!handler) throw new Error(`the node at ${own.network.aztecNode} names no fee asset handler`)
	return handler.toString()
}

const SPONSOR_MINTS = 2

/**
 * `fund-sponsor --deposit-only` to the file's SponsoredFPC, then twice more: the first mints, approves and
 * deposits exactly its amount into the portal; the second finds the deposit in its journal, and the third,
 * its journal stripped of the deposit as a lost receipt leaves it, finds it on chain. Neither rerun moves
 * the deployer's nonce.
 */
async function fundSponsorDeposit(c: Ctx): Promise<void> {
	const args = [
		c.file,
		"--to",
		"sponsor",
		"--mints",
		String(SPONSOR_MINTS),
		"--deposit-only",
		"--fee-asset-handler",
		await liveFeeAssetHandler(),
	]
	const first = await must(c, "fund-sponsor", args)
	const field = (name: string, key: string) => BigInt(String(first.find((e) => e.event === name)?.[key]))
	const amount = field("sponsor-quote", "amount")
	const events = first.map((e) => String(e.event))
	const deposited = first.find((e) => e.event === "deposited")
	if (events.filter((e) => e === "minted").length !== SPONSOR_MINTS || !deposited)
		throw new Error(`fund-sponsor did not mint ${SPONSOR_MINTS} times and deposit: ${events.join(", ")}`)
	if (field("balances-after", "portalFee") - field("balances-before", "portalFee") !== amount)
		throw new Error(`the portal did not gain exactly the ${amount} deposited`)
	const portal = String(first.find((e) => e.event === "sponsor-quote")?.portal) as Address
	for (const lost of [false, true]) await rerunDepositsNothing(c, args, { deposited, portal }, lost)
}

/**
 * Reruns `fund-sponsor` after a landed deposit, its journal first stripped of the deposit when `lost`: it
 * must send nothing from the deployer, read through the fork, and record the deposit again only when `lost`.
 */
async function rerunDepositsNothing(c: Ctx, args: string[], first: { deposited: Event; portal: Address }, lost: boolean): Promise<void> {
	const { deposited, portal } = first
	const d = loadScratch(c)
	const l1 = createPublicClient({ transport: http(c.forkUrl), ccipRead: false })
	const deployer = d.expected?.l1Deployer as Address
	const nonce = await l1.getTransactionCount({ address: deployer })
	if (lost) {
		const bind = { chainId: await l1.getChainId(), portal, deployer }
		const journal = journalPath(String(c.env.PP_TESTNET_RUN_ROOT), "fund-sponsor-rehearse-fork", bind)
		const { deposit: _, ...stripped } = JSON.parse(readFileSync(journal, "utf8")) as Record<string, unknown>
		writeFileSync(journal, JSON.stringify(stripped), { mode: 0o600 })
	}
	const again = await must(c, "fund-sponsor", args)
	const names = again.map((e) => String(e.event))
	const found = again.find((e) => e.event === "deposited")
	if (!names.includes("claim-pending") || names.some((e) => ["minted", "approved"].includes(e)))
		throw new Error(`the rerun after a landed deposit sent again: ${names.join(", ")}`)
	if (lost !== (found?.txHash === deposited.txHash && found?.key === deposited.key))
		throw new Error(`the rerun ${lost ? "did not find the deposit on chain" : "recorded a deposit again"}: ${names.join(", ")}`)
	if ((await l1.getTransactionCount({ address: deployer })) !== nonce)
		throw new Error("a rerun after a landed deposit sent from the deployer")
}

/**
 * Runs `body` on an anvil fork of Sepolia at its last finalized block, with a scratch home for `keys`.
 * On success the run's directory goes; on failure only its scratch home does, and its logs stay.
 */
export async function onFork<T>(runId: string, tag: string, log: (line: string) => void, body: (f: OnFork) => Promise<T>): Promise<T> {
	const cleanup = new CleanupStack()
	cleanup.push(() => releasePorts(runId))
	const dir = join(homedir(), ".cache", "pp", "testnet", "rehearse", runId)
	mkdirSync(join(dir, "home"), { recursive: true, mode: 0o700 })
	try {
		const own = parseDeployment(JSON.parse(readFileSync(OWN, "utf8")))
		const live = createPublicClient({ transport: http(own.network.l1Rpc), ccipRead: false })
		const block = (await live.getBlock({ blockTag: "finalized" })).number
		const fork = await startForkAnvil({ endpoint: own.network.l1Rpc, block, runId, dataDir: dir, cleanup })
		const env = cliEnv(dir)
		log(`[${tag}] Sepolia fork at block ${block}`)
		const out = await body({ runId, dir, block, fork, env, cleanup })
		rmSync(dir, { recursive: true, force: true })
		return out
	} catch (e) {
		rmSync(join(dir, "home"), { recursive: true, force: true })
		log(`[${tag}] failed; its logs stay in ${dir}, and its scratch home with the scratch key file is deleted`)
		throw e
	} finally {
		await cleanup.run()
	}
}

export const forkRehearsal = (log: (line: string) => void): Promise<ForkResult> =>
	onFork(`pp-testnet-rehearse-${process.pid}`, "fork", log, async ({ runId, dir, block, fork, env, cleanup }) => {
		const c: Ctx = {
			dir,
			file: join(dir, "testnet-own.json"),
			env,
			forkUrl: fork.url,
			sendUrl: fork.url,
			log,
			modeArgs: ["--rehearse-fork", fork.url],
			tag: "fork",
			outputs: [],
		}
		const { step, ran } = stepsOf(FORK_STEPS)
		const addresses = await step("keys", () => scratchFile(c, join(dir, "home"), runId))
		await fork.rpc("anvil_setBalance", [addresses.L1_DEPLOYER_KEY as Address, numberToHex(parseEther("10"))])
		await step("fund", () => must(c, "fund", [c.file]))
		const deployed = await step("deploy-pool", () => must(c, "deploy-pool", [c.file]))
		promote(c, deployed, "pool-deployed")
		const poolSpentWei = BigInt(String(deployed.find((e) => e.event === "pool-deployed")?.spentWei))
		await step("verify-deployment --pool-only", () => must(c, "verify-deployment", [c.file, "--pool-only"]))
		const { asp, url, logFile } = await step("asp for both owners", () => startAsp(c, cleanup))
		const debit = await step("seed, seed --recipient", () => approvals(c, url))
		await step("seed --demo", () => demoDeposit(c, url))
		await step("asp stops", async () => {
			if (!(await killGroup(asp)) || asp.exitReason() !== "exit code 0" || !readFileSync(logFile, "utf8").includes('"asp-stopped"'))
				throw new Error(`the asp did not stop clean (${asp.exitReason()})`)
		})
		const gas = await step("gas within budgets", async () => {
			const spent = budgetCheck(await gasBySender(fork.url, block), addresses)
			if (!spent.demoOwner) throw new Error("the demo owner spent no gas, so its keystore was not registered from its own key")
			return spent
		})
		await step("fund-sponsor --deposit-only, then reruns on its journal and on the chain that deposit nothing", () =>
			fundSponsorDeposit(c),
		)
		await step("no key left", async () => assertNoKeyLeft(c, join(dir, "home"), [logFile, ...filesUnder(join(dir, "runs"))]))
		return { block, gas, debit, poolSpentWei, steps: ran() }
	})
