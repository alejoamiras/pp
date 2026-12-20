/**
 * Rehearsal part `tee`: `deploy-tee-registry`, `tee-register` and `cosign-settle` through their command bodies on a
 * bare anvil this run owns, at Sepolia's chain id with genesis at N3a run 3's attestation time, so CertManager verifies that attestation's real
 * certificate chain inside its validity window (the leaf's starts 3 s before the attestation). The real TeeRegistry, CertManager and NitroValidator; the forge test
 * fakes for the rollup, Inbox, Outbox and pool. Keys are anvil's well-known ones in a scratch key file: the testnet
 * key file is never read. Needs `contracts/bridge/evm/out` at the committed build.
 *
 * The registry pins run 3's image, which the committed `enclave/measurements.json` no longer names: the success cases
 * bind the `nitro-run3.measurements.json` fixture as the measured image, and the same attestation under the committed
 * file is refused. A settle needs a co-signature from a registered key, which only an enclave holds, so the settle
 * case plants an anvil key as registered and the portal's reserve by storage writes, each read back through its
 * getter; every contract keeps its pinned code. The standalone case deploys a second registry with
 * `deploy-tee-registry`, promotes its candidate `tee` section into a file without a bridge, and registers run 3's
 * attestation there. Its anvil's blocks hold the creations' gas limits; it enforces no 2^24 cap, so admission past 2^24
 * is not shown here.
 */
import { closeSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { predictPortal } from "@pp/bridge-core/portal-address"
import { cosignExitDigestV2, l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import { exitContentV1 } from "@pp/bridge-spec/encode"
import { claimPort, releasePorts, rowsOwnedBy } from "@pp/run-isolation/ports"
import { CleanupStack } from "@pp/run-isolation/process"
import {
	type Abi,
	type Address,
	createPublicClient,
	createWalletClient,
	encodeAbiParameters,
	getContractAddress,
	type Hex,
	http,
	keccak256,
	numberToHex,
	pad,
	parseAbi,
	type PublicClient,
	type WalletClient,
} from "viem"
import { privateKeyToAccount, serializeSignature, sign } from "viem/accounts"
import { runDir } from "../cli/common"
import { cosignSettle } from "../cli/cosign-settle-run"
import { deployTeeRegistry } from "../cli/deploy-tee-registry-run"
import { parseExit, revertOf, settleData } from "../cosign-settle"
import { teeRegister } from "../cli/tee-register-run"
import { buildMismatch, FORGE_OUT } from "../creation"
import { firstLine, GuardError } from "../errors"
import { keyFilePath } from "../keyfile"
import { SEPOLIA } from "../network"
import { parseDeployment } from "../schema"
import { initLedger, openLedger } from "../sepolia-spend"
import { attestedEnclave } from "../tee-attestation"
import { measuredPcr0, pcr0Hash } from "../tee-pins"
import { anvilKey, type LocalChain, startLocalAnvil, startMiner } from "./local-chain"
import { type RpcProxy, startRpcProxy } from "./rpc-proxy"

const FIXTURES = fileURLToPath(new URL("../../fixtures/", import.meta.url))
const OWN = fileURLToPath(new URL("../../deployments/testnet-own.json", import.meta.url))
const RUN3_REPLY = JSON.parse(readFileSync(join(FIXTURES, "nitro-run3.rpc-result.json"), "utf8")) as { attestation: string }
const RUN3 = attestedEnclave(RUN3_REPLY, new Uint8Array(Buffer.from(RUN3_REPLY.attestation, "base64")))
const RUN3_T = BigInt(Math.floor(RUN3.attestation.timestampMs / 1000))
const RUN3_PCR0 = measuredPcr0(join(FIXTURES, "nitro-run3.measurements.json"))
const HUB = pad("0x0b1d", { size: 32 })
const STANDALONE_RECIPIENT = pad("0x0c1d", { size: 32 })
/** A block gas limit that holds the largest creation's gas limit. */
const BLOCK_GAS_LIMIT = 60_000_000n
const AMOUNT = 1_000_000n
const BASE_FEE = 100_000_000n

const ERC20 = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"])
const ROLLUP = parseAbi([
	"function getVersion() view returns (uint256)",
	"function setProven(uint256 checkpoint)",
	"function setArchive(uint256 checkpoint, bytes32 root)",
])
const FACTORY = parseAbi(["function createPortal(address token) returns (address)"])
const READS = parseAbi([
	"function isTeeRegistered(address tee) view returns (bool)",
	"function grossAccepted() view returns (uint256)",
	"function exitPaid(bytes32 exitId) view returns (bool)",
])

type Ctx = {
	dir: string
	chain: LocalChain
	/** The read endpoint the commands' files name: a recording front for the same anvil, so reads and sends part. */
	front: RpcProxy
	l1: PublicClient
	wallet: WalletClient
	env: NodeJS.ProcessEnv
	ledger: string
	log: (line: string) => void
}

type Stack = {
	rollup: Address
	l1Registry: Address
	inbox: Address
	outbox: Address
	rollupVersion: number
	token: Address
	vault: Address
	registry: Address
	factory: Address
	factoryTx: Hex
	portal: Address
}

async function mined(c: Ctx, hash: Hex, what: string) {
	const r = await c.l1.waitForTransactionReceipt({ hash })
	if (r.status !== "success") throw new Error(`${what} reverted in ${hash}`)
	return r
}

async function deployTx(c: Ctx, file: string, name: string, args: readonly unknown[] = []): Promise<{ at: Address; tx: Hex }> {
	const a = JSON.parse(readFileSync(join(FORGE_OUT, file, `${name}.json`), "utf8")) as { abi: Abi; bytecode: { object: Hex } }
	const tx = await c.wallet.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account: c.wallet.account!, chain: null })
	const at = (await mined(c, tx, `${name}'s deploy`)).contractAddress
	if (!at) throw new Error(`${name}'s deploy created nothing`)
	return { at, tx }
}

const deploy = async (c: Ctx, file: string, name: string, args: readonly unknown[] = []): Promise<Address> =>
	(await deployTx(c, file, name, args)).at

async function write(c: Ctx, address: Address, abi: Abi, functionName: string, args: readonly unknown[]) {
	const hash = await c.wallet.writeContract({ address, abi, functionName, args, account: c.wallet.account!, chain: null })
	await mined(c, hash, functionName)
}

/** The fakes, the real attestation contracts with a registry pinning run 3's image, and a portal generation over them. */
async function deployStack(c: Ctx): Promise<Stack> {
	const inbox = await deploy(c, "AztecFakes.sol", "CapturingInbox")
	const outbox = await deploy(c, "AztecFakes.sol", "CapturingOutbox")
	const rollup = await deploy(c, "AztecFakes.sol", "FakeRollup", [inbox, outbox])
	const l1Registry = await deploy(c, "AztecFakes.sol", "FakeRegistry", [rollup])
	const rollupVersion = Number(await c.l1.readContract({ address: rollup, abi: ROLLUP, functionName: "getVersion" }))
	const certManager = await deploy(c, "CertManager.sol", "CertManager")
	const nitroValidator = await deploy(c, "NitroValidator.sol", "NitroValidator", [certManager])
	const registry = await deploy(c, "TeeRegistry.sol", "TeeRegistry", [
		pcr0Hash(RUN3_PCR0),
		certManager,
		nitroValidator,
		l1Registry,
		BigInt(rollupVersion),
		HUB,
	])
	const token = await deploy(c, "MintableERC20.sol", "MintableERC20", ["Rehearsal USD", "rUSD", 6, 1_000_000n])
	const vault = await deploy(c, "MockPoolVault.sol", "MockPoolVault")
	const guardian = c.wallet.account?.address as Address
	const { at: factory, tx: factoryTx } = await deployTx(c, "PortalFactory.sol", "PortalFactory", [
		l1Registry,
		HUB,
		vault,
		registry,
		guardian,
	])
	await write(c, factory, FACTORY, "createPortal", [token])
	const portal = predictPortal(factory, getContractAddress({ from: factory, nonce: 1n }), token) as Address
	return { rollup, l1Registry, inbox, outbox, rollupVersion, token, vault, registry, factory, factoryTx, portal }
}

/** The own target's file with this chain's contracts, endpoints and anvil account 0 as the L1 deployer. */
function scratchDeployment(c: Ctx, s: Stack): string {
	const own = JSON.parse(readFileSync(OWN, "utf8"))
	const { bridge: _bridge, ...target } = own
	const { lifetimeCap: _cap, ...expected } = own.expected
	const word = (n: number) => pad(numberToHex(n), { size: 32 })
	const d = {
		...target,
		network: { ...own.network, l1ChainId: SEPOLIA, ...pick(s), l1Rpc: c.front.url, l1SendRpc: c.chain.url },
		expected: { ...expected, l1Deployer: privateKeyToAccount(anvilKey(0)).address },
		pool: { ...own.pool, poolVault: s.vault, asset: s.token, deployBlock: "1" },
		bridge: {
			factory: s.factory,
			portal: s.portal,
			hub: HUB,
			token: word(21),
			registry: word(22),
			deployBlock: "1",
			decimals: 6,
			nameWord: word(25),
			symbolWord: word(26),
			factoryTx: s.factoryTx,
		},
	}
	parseDeployment(d)
	const file = join(c.dir, "testnet-tee.json")
	writeFileSync(file, JSON.stringify(d, null, 2))
	return file
}

/** The commands read through the front and send to the anvil itself, as a live file's `l1Rpc` and `l1SendRpc` part. */
const fork = (c: Ctx) => ["--rehearse-fork", c.front.url, "--rehearse-fork-send", c.chain.url]

/** The only reads a command makes on `l1Rpc`: the guards' check that it serves the chain and is the pinned anvil. */
const GUARD_READS = new Set(["eth_chainId", "web3_clientVersion"])

const pick = (s: Stack) => ({
	rollup: s.rollup,
	l1Registry: s.l1Registry,
	inbox: s.inbox,
	outbox: s.outbox,
	rollupVersion: s.rollupVersion,
})

/** `<dir>/<name>/` with the fixture's reply as `rpc_result.json` and its COSE bytes as `attestation.cose`. */
function attestationDir(c: Ctx, fixture: string): string {
	const rpc = JSON.parse(readFileSync(join(FIXTURES, `${fixture}.rpc-result.json`), "utf8")) as { attestation: string }
	const dir = join(c.dir, fixture)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	writeFileSync(join(dir, "rpc_result.json"), JSON.stringify(rpc))
	writeFileSync(join(dir, "attestation.cose"), Buffer.from(rpc.attestation, "base64"))
	return dir
}

async function refused(guard: string, run: () => Promise<number>): Promise<string> {
	try {
		await run()
	} catch (e) {
		if (e instanceof GuardError && e.guard === guard) return firstLine(e.message)
		throw e
	}
	throw new Error(`the command returned where a ${guard} refusal was expected`)
}

const ledgerRows = (c: Ctx): string[] => {
	const { fd, rows } = openLedger(c.ledger)
	closeSync(fd)
	return rows.map((r) => `${r.step}:${r.kind}:${r.wei}`)
}

/** The own target's file with this chain's network and endpoints and no pool or bridge: a standalone registry's. */
function standaloneDeployment(c: Ctx, s: Stack, tee?: unknown): string {
	const own = JSON.parse(readFileSync(OWN, "utf8"))
	const { bridge: _bridge, pool: _pool, ...target } = own
	const { lifetimeCap: _cap, ...expected } = own.expected
	const d = {
		...target,
		network: { ...own.network, l1ChainId: SEPOLIA, ...pick(s), l1Rpc: c.front.url, l1SendRpc: c.chain.url },
		expected: { ...expected, l1Deployer: privateKeyToAccount(anvilKey(0)).address, teeL2Recipient: STANDALONE_RECIPIENT },
		...(tee === undefined ? {} : { tee }),
	}
	parseDeployment(d)
	const file = join(c.dir, tee === undefined ? "testnet-tee-standalone.json" : "testnet-tee-standalone-promoted.json")
	writeFileSync(file, JSON.stringify(d, null, 2))
	return file
}

/** deploy-tee-registry's three creations, its candidate promoted into the file, and run 3 registered on that registry. */
async function standaloneCases(c: Ctx, s: Stack): Promise<string[]> {
	const mode = { kind: "rehearse-fork" as const, url: c.front.url }
	const deployArgv = (file: string) => [file, "--ledger", c.ledger, ...fork(c)]
	const before = ledgerRows(c).length
	const bare = standaloneDeployment(c, s)
	const runs = process.env.PP_TESTNET_RUN_ROOT
	process.env.PP_TESTNET_RUN_ROOT = join(c.dir, "runs")
	try {
		if ((await deployTeeRegistry(deployArgv(bare), RUN3_PCR0, c.env)) !== 0) throw new Error("deploy-tee-registry did not finish")
		const dir = runDir(parseDeployment(JSON.parse(readFileSync(bare, "utf8"))), "deploy-tee-registry", mode)
		const { tee } = JSON.parse(readFileSync(join(dir, "candidate-tee.json"), "utf8")) as { tee: { registry: Address } }
		const deployed = ledgerRows(c).slice(before)
		if (deployed.length !== 6) throw new Error(`deploy-tee-registry wrote ${deployed.length} ledger rows, not three sends' 6`)
		const out = [`standalone: deployed CertManager, NitroValidator and TeeRegistry ${tee.registry}; ${deployed.join(" ")}`]
		const file = standaloneDeployment(c, s, tee)
		const argv = [file, "--attestation", attestationDir(c, "nitro-run3"), "--ledger", c.ledger, ...fork(c)]
		if ((await teeRegister(argv, RUN3_PCR0, c.env)) !== 0) throw new Error("tee-register on the standalone registry did not finish")
		if (!(await c.l1.readContract({ address: tee.registry, abi: READS, functionName: "isTeeRegistered", args: [RUN3.tee] })))
			throw new Error(`the standalone registry does not hold ${RUN3.tee}`)
		const sent = (ledgerRows(c).length - before - deployed.length) / 2
		if (sent !== 7) throw new Error(`tee-register sent ${sent} transactions on the standalone registry, not 7`)
		out.push(`standalone: registered ${RUN3.tee} in ${sent} transactions`)
		out.push(`standalone, a second deploy: ${await refused("journal", () => deployTeeRegistry(deployArgv(bare), RUN3_PCR0, c.env))}`)
		return out
	} finally {
		if (runs === undefined) delete process.env.PP_TESTNET_RUN_ROOT
		else process.env.PP_TESTNET_RUN_ROOT = runs
	}
}

async function registerCases(c: Ctx, file: string, s: Stack): Promise<string[]> {
	const argv = (fixture: string) => [file, "--attestation", attestationDir(c, fixture), "--ledger", c.ledger, ...fork(c)]
	const out: string[] = []
	out.push(`run 2: ${await refused("attestation", () => teeRegister(argv("nitro-run2.TEST-ONLY-PCR0"), RUN3_PCR0, c.env))}`)
	out.push(`run 3, committed image: ${await refused("enclave", () => teeRegister(argv("nitro-run3"), measuredPcr0(), c.env))}`)
	if (ledgerRows(c).length) throw new Error("a refused run wrote to the ledger")
	const t0 = (await c.l1.getBlock()).timestamp
	if ((await teeRegister(argv("nitro-run3"), RUN3_PCR0, c.env)) !== 0) throw new Error("tee-register did not finish")
	const t1 = (await c.l1.getBlock()).timestamp
	const tee = RUN3.tee
	if (!(await c.l1.readContract({ address: s.registry, abi: READS, functionName: "isTeeRegistered", args: [tee] })))
		throw new Error(`the registry does not hold ${tee}`)
	const rows = ledgerRows(c)
	if (rows.length !== 14) throw new Error(`tee-register wrote ${rows.length} ledger rows, not seven sends' 14`)
	out.push(`run 3, its image: registered ${tee} in ${rows.length / 2} transactions, chain time +${t0 - RUN3_T}..+${t1 - RUN3_T} s`)
	for (const r of rows) out.push(`  ${r}`)
	if ((await teeRegister(argv("nitro-run3"), RUN3_PCR0, c.env)) !== 0 || ledgerRows(c).length !== rows.length)
		throw new Error("a rerun on a registered key sent something")
	out.push("rerun: already registered, nothing sent")
	return out
}

/**
 * A registered anvil key, two proven checkpoints with their roots, and a reserve and token balance of two exits, so a
 * replay passes the reserve check and reaches the portal's once-only exit id.
 */
async function plantSettle(c: Ctx, s: Stack): Promise<Address> {
	const signer = privateKeyToAccount(anvilKey(5)).address
	const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [signer, 0n]))
	await c.chain.rpc("anvil_setStorageAt", [s.registry, slot, pad("0x01", { size: 32 })])
	await c.chain.rpc("anvil_setStorageAt", [s.portal, pad("0x00", { size: 32 }), pad(numberToHex(2n * AMOUNT), { size: 32 })])
	await write(c, s.token, ERC20, "mint", [s.portal, 2n * AMOUNT])
	await write(c, s.rollup, ROLLUP, "setProven", [14n])
	await write(c, s.rollup, ROLLUP, "setArchive", [13n, pad("0x13", { size: 32 })])
	await write(c, s.rollup, ROLLUP, "setArchive", [14n, pad("0x14", { size: 32 })])
	const registered = await c.l1.readContract({ address: s.registry, abi: READS, functionName: "isTeeRegistered", args: [signer] })
	const reserve = await c.l1.readContract({ address: s.portal, abi: READS, functionName: "grossAccepted" })
	if (!registered || reserve !== 2n * AMOUNT) throw new Error(`the planted state reads registered=${registered}, reserve=${reserve}`)
	return signer
}

async function settleCase(c: Ctx, file: string, s: Stack): Promise<string[]> {
	const signer = await plantSettle(c, s)
	const payee = privateKeyToAccount(anvilKey(6)).address
	const exitId = keccak256("0x7265686561727361")
	const messageHash = l2ToL1MessageHash({
		hub: HUB,
		rollupVersion: BigInt(s.rollupVersion),
		portal: s.portal,
		chainId: BigInt(SEPOLIA),
		content: exitContentV1({ payee, amount: AMOUNT }),
	})
	const digest = cosignExitDigestV2({ teeRegistry: s.registry, archiveRoot: pad("0x14", { size: 32 }), messageHash, exitId })
	const signature = serializeSignature(await sign({ hash: digest, privateKey: anvilKey(5) }))
	const exit = {
		portal: s.portal,
		payee,
		amount: String(AMOUNT),
		epoch: "1",
		numCheckpointsInEpoch: "1",
		leafIndex: "0",
		path: [],
		cosign: { checkpointNumber: "14", exitId, signature },
		rejectionCheckpoint: "13",
	}
	const exitFile = join(c.dir, "exit.json")
	writeFileSync(exitFile, JSON.stringify(exit))
	const argv = [file, "--exit", exitFile, "--ledger", c.ledger, ...fork(c)]
	const out = [`settle, committed image: ${await refused("pins", () => cosignSettle(argv, measuredPcr0(), c.env))}`]
	const before = ledgerRows(c).length
	if ((await cosignSettle(argv, RUN3_PCR0, c.env)) !== 0) throw new Error("cosign-settle did not finish")
	const paid = await c.l1.readContract({ address: s.token, abi: ERC20, functionName: "balanceOf", args: [payee] })
	const spent = await c.l1.readContract({ address: s.portal, abi: READS, functionName: "exitPaid", args: [exitId] })
	if (paid !== AMOUNT || !spent) throw new Error(`the payee holds ${paid} and exitPaid is ${spent}`)
	const replay = await revertOf(c.l1, payee, s.portal, settleData(parseExit(exit)))
	if (replay?.name !== "ExitAlreadyPaid") throw new Error(`a replay gives ${replay?.name ?? "no revert"}, not ExitAlreadyPaid`)
	out.push(
		`settle, its image: ${AMOUNT} paid to ${payee}, co-signed by the planted ${signer}, a replay reverts ExitAlreadyPaid; ${ledgerRows(c).slice(before).join(" ")}`,
	)
	return out
}

/** Every read the three commands made on `l1Rpc` was a guard's: the rest went where they send. */
function readsOnSendEndpoint(c: Ctx): string {
	const off = [...new Set(c.front.methods)].filter((m) => !GUARD_READS.has(m))
	if (off.length) throw new Error(`a command read ${off.join(", ")} on l1Rpc, not on its send endpoint`)
	return `l1Rpc served the commands only the guards' ${[...new Set(c.front.methods)].join(" and ")} (${c.front.methods.length} calls)`
}

async function onChain(c: Omit<Ctx, "l1" | "wallet" | "env" | "ledger">): Promise<string[]> {
	const transport = http(c.chain.url)
	const l1 = createPublicClient({ transport, ccipRead: false }) as PublicClient
	const wallet = createWalletClient({ account: privateKeyToAccount(anvilKey(1)), transport, ccipRead: false })
	const keysHome = join(c.dir, "keys-home")
	mkdirSync(join(keysHome, ".config", "pp"), { recursive: true, mode: 0o700 })
	writeFileSync(keyFilePath(keysHome), `L1_DEPLOYER_KEY=${anvilKey(0)}\n`, { mode: 0o600 })
	const ledger = join(c.dir, "spend.tsv")
	initLedger(ledger)
	const ctx: Ctx = { ...c, l1, wallet, env: { ...process.env, PP_TESTNET_SCRATCH_HOME: keysHome }, ledger }
	const s = await deployStack(ctx)
	const file = scratchDeployment(ctx, s)
	const miner = await startMiner(c.chain.rpc, 500)
	miner.holdBaseFee(BASE_FEE)
	try {
		const out = [...(await registerCases(ctx, file, s)), ...(await standaloneCases(ctx, s)), ...(await settleCase(ctx, file, s))]
		return [...out, readsOnSendEndpoint(ctx)]
	} finally {
		await miner.stop()
	}
}

export async function teeRehearsal(log: (line: string) => void): Promise<{ outcome: string[] }> {
	const mismatch = buildMismatch()
	if (mismatch) throw new Error(`contracts/bridge/evm/out is not the committed build (${mismatch})`)
	const runId = `pp-testnet-rehearse-tee-${process.pid}`
	const dir = join(homedir(), ".cache", "pp", "testnet", "rehearse", runId)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	const cleanup = new CleanupStack()
	cleanup.push(() => releasePorts(runId))
	try {
		const args = ["--timestamp", String(RUN3_T), "--block-base-fee-per-gas", String(BASE_FEE), "--gas-limit", String(BLOCK_GAS_LIMIT)]
		const chain = await startLocalAnvil({ runId, service: "tee-anvil", dir, cleanup, chainId: SEPOLIA, args })
		const front = await startRpcProxy(chain.url, await claimPort(runId, "tee-read-front"))
		cleanup.push(() => front.close())
		const outcome = await onChain({ dir, chain, front, log })
		for (const line of outcome) log(`[tee] ${line}`)
		await cleanup.run()
		if (rowsOwnedBy(runId) !== 0) throw new Error(`${runId} still holds port rows`)
		rmSync(dir, { recursive: true, force: true })
		return { outcome }
	} catch (e) {
		log(`[tee] failed; its logs and files stay in ${dir}`)
		throw e
	} finally {
		await cleanup.run()
	}
}
