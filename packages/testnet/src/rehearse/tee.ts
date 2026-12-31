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
 * attestation there. A second portal generation then binds that registry as `deploy` binds it on Sepolia (the guard
 * `deploy` runs, then the factory; `deploy`'s L2 half needs an Aztec node), and `tee-register` and `cosign-settle` run
 * through its portal, beside a refusal for each mismatch of file, pin and chain. On that file the bot's list key is read
 * as `bot` reads it and the bot's signer signs a record with it; the bot's poster is not run, so posting on L2 is not
 * shown here. Its anvil's blocks hold the creations' gas limits; it enforces no 2^24 cap, so admission past 2^24 is
 * not shown here either.
 */
import { closeSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { RecordSigner } from "@pp/asp-bot"
import { signerConfigOf } from "@pp/asp-bot/standalone"
import { predictPortal } from "@pp/bridge-core/portal-address"
import { buildLeanImt } from "@pp/bridge-spec"
import { aspRecordDigestV1 } from "@pp/bridge-spec/aztec/asp-record"
import { cosignExitDigestV2, l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import { exitContentV1 } from "@pp/bridge-spec/encode"
import { claimPort, releasePorts, rowsOwnedBy } from "@pp/run-isolation/ports"
import { CleanupStack } from "@pp/run-isolation/process"
import { checkLinkHub } from "@pp/tee-policy/link"
import type { InstancePreimage } from "@pp/tee-policy/policy-signer"
import {
	type Abi,
	type Address,
	createPublicClient,
	createWalletClient,
	encodeAbiParameters,
	getContractAddress,
	type Hex,
	http,
	isAddressEqual,
	keccak256,
	numberToHex,
	pad,
	parseAbi,
	type PublicClient,
	recoverAddress,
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
import { standaloneBotRun } from "../bot-run"
import { hubTeeOf, treeHub, treeTokenClassId } from "../class-pins"
import { readListKey, type TeeBinding, teeRegistryFor } from "../guards"
import { createListKey, generateKey, keyFilePath, listKeyPath } from "../keyfile"
import { SEPOLIA } from "../network"
import { generationName, parseDeployment } from "../schema"
import { initLedger, openLedger } from "../sepolia-spend"
import { attestedEnclave } from "../tee-attestation"
import { committedPcr0, fixturePcr0, pcr0Hash } from "../tee-pins"
import { checkedTeePin, type Full } from "../tee-targets"
import { anvilKey, type LocalChain, startLocalAnvil, startMiner } from "./local-chain"
import { type RpcProxy, startRpcProxy } from "./rpc-proxy"

const FIXTURES = fileURLToPath(new URL("../../fixtures/", import.meta.url))
const OWN = fileURLToPath(new URL("../../deployments/testnet-own.json", import.meta.url))
const RUN3_REPLY = JSON.parse(readFileSync(join(FIXTURES, "nitro-run3.rpc-result.json"), "utf8")) as { attestation: string }
const RUN3 = attestedEnclave(RUN3_REPLY, new Uint8Array(Buffer.from(RUN3_REPLY.attestation, "base64")))
const RUN3_T = BigInt(Math.floor(RUN3.attestation.timestampMs / 1000))
const RUN3_PCR0 = fixturePcr0(join(FIXTURES, "nitro-run3.measurements.json"))
const HUB = pad("0x0b1d", { size: 32 })
const STANDALONE_RECIPIENT = pad("0x0c1d", { size: 32 })
/** The bound generation's ASP registry, which its hub names and passes to every token. */
const BOUND_ASP_REGISTRY = pad(numberToHex(22), { size: 32 })
const BOUND_GENERATION = 8
/** Two approved deposits' labels: a record signs a nonzero pool root. */
const POOL_LEAVES = [1n, 2n]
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

/** A portal generation: the registry its implementation binds, its portal and the hub its exits name. */
type Generation = { registry: Address; portal: Address; hub: Hex }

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
const forkMode = (c: Ctx) => ({ kind: "rehearse-fork" as const, url: c.front.url })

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
async function standaloneCases(c: Ctx, s: Stack): Promise<{ out: string[]; promoted: string }> {
	const mode = forkMode(c)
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
		out.push(await keylessBinding(c, file, tee.registry))
		const argv = [file, "--attestation", attestationDir(c, "nitro-run3"), "--ledger", c.ledger, ...fork(c)]
		if ((await teeRegister(argv, RUN3_PCR0, c.env)) !== 0) throw new Error("tee-register on the standalone registry did not finish")
		if (!(await c.l1.readContract({ address: tee.registry, abi: READS, functionName: "isTeeRegistered", args: [RUN3.tee] })))
			throw new Error(`the standalone registry does not hold ${RUN3.tee}`)
		const sent = (ledgerRows(c).length - before - deployed.length) / 2
		if (sent !== 7) throw new Error(`tee-register sent ${sent} transactions on the standalone registry, not 7`)
		out.push(`standalone: registered ${RUN3.tee} in ${sent} transactions`)
		out.push(`standalone, a second deploy: ${await refused("journal", () => deployTeeRegistry(deployArgv(bare), RUN3_PCR0, c.env))}`)
		return { out, promoted: file }
	} finally {
		if (runs === undefined) delete process.env.PP_TESTNET_RUN_ROOT
		else process.env.PP_TESTNET_RUN_ROOT = runs
	}
}

/** Deploy's binding of the promoted registry before anything is registered on it: no key is held, and none is asked for. */
async function keylessBinding(c: Ctx, file: string, registry: Address): Promise<string> {
	if (await c.l1.readContract({ address: registry, abi: READS, functionName: "isTeeRegistered", args: [RUN3.tee] }))
		throw new Error(`the fresh registry ${registry} already holds ${RUN3.tee}`)
	const binding = await teeRegistryFor(forkMode(c), c.l1, parseDeployment(JSON.parse(readFileSync(file, "utf8"))), RUN3_PCR0)
	if (binding.keyRequired || !binding.pin || !isAddressEqual(binding.registry, registry))
		throw new Error("deploy's binding of the fresh registry asked for a key or bound another registry")
	return `standalone, before any registration: deploy's binding takes ${registry} with no key held, pinning PCR0 hash ${binding.pin.pcr0Hash}`
}

async function registerCases(c: Ctx, file: string, s: Stack): Promise<string[]> {
	const argv = (fixture: string) => [file, "--attestation", attestationDir(c, fixture), "--ledger", c.ledger, ...fork(c)]
	const out: string[] = []
	out.push(`run 2: ${await refused("attestation", () => teeRegister(argv("nitro-run2.TEST-ONLY-PCR0"), RUN3_PCR0, c.env))}`)
	out.push(`run 3, committed image: ${await refused("enclave", () => teeRegister(argv("nitro-run3"), committedPcr0(), c.env))}`)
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
async function plantSettle(c: Ctx, s: Stack, g: Generation): Promise<Address> {
	const signer = privateKeyToAccount(anvilKey(5)).address
	const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [signer, 0n]))
	await c.chain.rpc("anvil_setStorageAt", [g.registry, slot, pad("0x01", { size: 32 })])
	await c.chain.rpc("anvil_setStorageAt", [g.portal, pad("0x00", { size: 32 }), pad(numberToHex(2n * AMOUNT), { size: 32 })])
	await write(c, s.token, ERC20, "mint", [g.portal, 2n * AMOUNT])
	await write(c, s.rollup, ROLLUP, "setProven", [14n])
	await write(c, s.rollup, ROLLUP, "setArchive", [13n, pad("0x13", { size: 32 })])
	await write(c, s.rollup, ROLLUP, "setArchive", [14n, pad("0x14", { size: 32 })])
	const registered = await c.l1.readContract({ address: g.registry, abi: READS, functionName: "isTeeRegistered", args: [signer] })
	const reserve = await c.l1.readContract({ address: g.portal, abi: READS, functionName: "grossAccepted" })
	if (!registered || reserve !== 2n * AMOUNT) throw new Error(`the planted state reads registered=${registered}, reserve=${reserve}`)
	return signer
}

/** The exit `g`'s portal pays `payee` for `exitId`, co-signed by the planted key for `g`'s registry and hub. */
function exitOf(g: Generation, payee: Address, exitId: Hex, signature: Hex) {
	return {
		portal: g.portal,
		payee,
		amount: String(AMOUNT),
		epoch: "1",
		numCheckpointsInEpoch: "1",
		leafIndex: "0",
		path: [],
		cosign: { checkpointNumber: "14", exitId, signature },
		rejectionCheckpoint: "13",
	}
}

/** `cosign-settle`'s argv for an exit of `g`'s portal to anvil account `payeeIndex`, co-signed by the planted key. */
async function settleArgv(c: Ctx, file: string, s: Stack, g: Generation, payeeIndex: number, exitId: Hex) {
	const payee = privateKeyToAccount(anvilKey(payeeIndex)).address
	const messageHash = l2ToL1MessageHash({
		hub: g.hub,
		rollupVersion: BigInt(s.rollupVersion),
		portal: g.portal,
		chainId: BigInt(SEPOLIA),
		content: exitContentV1({ payee, amount: AMOUNT }),
	})
	const digest = cosignExitDigestV2({ teeRegistry: g.registry, archiveRoot: pad("0x14", { size: 32 }), messageHash, exitId })
	const exit = exitOf(g, payee, exitId, serializeSignature(await sign({ hash: digest, privateKey: anvilKey(5) })))
	const exitFile = join(c.dir, `exit-${exitId.slice(2, 10)}.json`)
	writeFileSync(exitFile, JSON.stringify(exit))
	return { argv: [file, "--exit", exitFile, "--ledger", c.ledger, ...fork(c)], exit, payee }
}

/** `cosign-settle` pays the exit once through `g`'s portal, and a replay reverts on the portal's once-only exit id. */
async function settled(c: Ctx, file: string, s: Stack, g: Generation, payeeIndex: number, exitId: Hex): Promise<string> {
	const signer = await plantSettle(c, s, g)
	const { argv, exit, payee } = await settleArgv(c, file, s, g, payeeIndex, exitId)
	const before = ledgerRows(c).length
	if ((await cosignSettle(argv, RUN3_PCR0, c.env)) !== 0) throw new Error("cosign-settle did not finish")
	const paid = await c.l1.readContract({ address: s.token, abi: ERC20, functionName: "balanceOf", args: [payee] })
	const spent = await c.l1.readContract({ address: g.portal, abi: READS, functionName: "exitPaid", args: [exitId] })
	if (paid !== AMOUNT || !spent) throw new Error(`the payee holds ${paid} and exitPaid is ${spent}`)
	const replay = await revertOf(c.l1, payee, g.portal, settleData(parseExit(exit)))
	if (replay?.name !== "ExitAlreadyPaid") throw new Error(`a replay gives ${replay?.name ?? "no revert"}, not ExitAlreadyPaid`)
	return `${AMOUNT} paid to ${payee}, co-signed by the planted ${signer}, a replay reverts ExitAlreadyPaid; ${ledgerRows(c).slice(before).join(" ")}`
}

async function settleCase(c: Ctx, file: string, s: Stack): Promise<string[]> {
	const g = { registry: s.registry, portal: s.portal, hub: HUB }
	const exitId = keccak256("0x7265686561727361")
	const { argv } = await settleArgv(c, file, s, g, 6, exitId)
	const out = [`settle, committed image: ${await refused("pins", () => cosignSettle(argv, committedPcr0(), c.env))}`]
	out.push(`settle, its image: ${await settled(c, file, s, g, 6, exitId)}`)
	return out
}

/** The bound generation's parts: what `deploy` creates and records for a generation bound to a standalone registry. */
type BoundParts = Generation & { factory: Address; factoryTx: Hex; pin: NonNullable<TeeBinding["pin"]>; tee: unknown; listSigner: Address }

/** A file with a variant of `b`'s sections: each key of `v` replaces that part, `tee: undefined` dropping the section. */
type Variant = { bridge?: Record<string, unknown>; expected?: Record<string, unknown>; tee?: unknown }

/** The own target's generation 8 bound to the standalone registry: tee, pool and bridge with its pin and list key. */
function boundDeployment(c: Ctx, s: Stack, b: BoundParts, name: string, v: Variant = {}): string {
	const own = JSON.parse(readFileSync(OWN, "utf8"))
	const { lifetimeCap: _cap, ...expected } = own.expected
	const word = (n: number) => pad(numberToHex(n), { size: 32 })
	const registryArgs = { admin: word(23), poster: word(24), birthIntake: word(27), aspSigner: b.listSigner, aspWindowSec: 900 }
	const d = {
		...own,
		generation: BOUND_GENERATION,
		network: { ...own.network, l1ChainId: SEPOLIA, ...pick(s), l1Rpc: c.front.url, l1SendRpc: c.chain.url },
		expected: {
			...expected,
			l1Deployer: privateKeyToAccount(anvilKey(0)).address,
			teeL2Recipient: STANDALONE_RECIPIENT,
			aspSigner: b.listSigner,
			aspWindowSec: 900,
			...v.expected,
		},
		pool: { ...own.pool, poolVault: s.vault, asset: s.token, deployBlock: "1" },
		tee: "tee" in v ? v.tee : b.tee,
		bridge: {
			factory: b.factory,
			portal: b.portal,
			hub: b.hub,
			token: word(21),
			registry: BOUND_ASP_REGISTRY,
			registryArgs,
			deployBlock: "1",
			decimals: 6,
			nameWord: word(25),
			symbolWord: word(26),
			factoryTx: b.factoryTx,
			...b.pin,
			...v.bridge,
		},
	}
	const file = join(c.dir, `testnet-tee-bound-${name}.json`)
	writeFileSync(file, JSON.stringify(d, null, 2))
	return file
}

/**
 * What `deploy` does on Sepolia before its L2 half, which needs an Aztec node: {@link teeRegistryFor} binds the
 * promoted standalone registry with no key held and returns its pin, the factory's address is predicted and its hub
 * derived from that address and the pin as `deploy` derives it, then a PortalFactory naming that hub and registry
 * creates the token's portal. The list key is written by `gen-list-key`'s writer into the scratch home.
 */
async function boundGeneration(c: Ctx, s: Stack, promoted: string): Promise<BoundParts> {
	const standalone = parseDeployment(JSON.parse(readFileSync(promoted, "utf8")))
	const binding = await teeRegistryFor(forkMode(c), c.l1, standalone, RUN3_PCR0)
	if (binding.keyRequired || !binding.pin) throw new Error("binding the standalone registry asked for a held key or gave no pin")
	const guardian = c.wallet.account?.address as Address
	const predicted = getContractAddress({ from: guardian, nonce: BigInt(await c.l1.getTransactionCount({ address: guardian })) })
	const hub = (await treeHub({ factory: predicted, registry: BOUND_ASP_REGISTRY, ...binding.pin })).address.toString() as Hex
	const args = [s.l1Registry, hub, s.vault, binding.registry, guardian]
	const { at: factory, tx: factoryTx } = await deployTx(c, "PortalFactory.sol", "PortalFactory", args)
	if (!isAddressEqual(factory, predicted)) throw new Error(`the factory deployed to ${factory}, not its predicted ${predicted}`)
	await write(c, factory, FACTORY, "createPortal", [s.token])
	const portal = predictPortal(factory, getContractAddress({ from: factory, nonce: 1n }), s.token) as Address
	const home = c.env.PP_TESTNET_SCRATCH_HOME as string
	const listSigner = createListKey(listKeyPath(generationName({ target: "own", generation: BOUND_GENERATION }), home))
	const g = { registry: binding.registry, portal, hub }
	// The section as the file holds it: the parse turns its block into a bigint, which JSON cannot write back.
	const tee = (JSON.parse(readFileSync(promoted, "utf8")) as { tee: unknown }).tee
	return { ...g, factory, factoryTx, pin: binding.pin, tee, listSigner }
}

/** The hub preimage a validity request carries for the hub `treeHub` derives from `b`. */
async function hubPreimage(b: Parameters<typeof treeHub>[0]): Promise<InstancePreimage> {
	const i = await treeHub(b)
	const { teeRegistry, teeL2Recipient } = hubTeeOf(b)
	const args = [await treeTokenClassId(), b.factory, b.registry, teeRegistry, teeL2Recipient]
	const preimage = { salt: i.salt, deployer: i.deployer, contractClassId: i.originalContractClassId, publicKeys: i.publicKeys }
	return { ...preimage, constructorArgs: args.map((a) => Fr.fromHexString(a)) }
}

/**
 * The enclave's hub check, the one its link check runs before any other read of a request, on the bound generation:
 * it takes the hub `deploy` derives from the pin, and refuses the unchecked hub of the same factory under that pin.
 */
async function hubLinkCases(b: BoundParts): Promise<string[]> {
	const core = { hub: b.hub, teeRegistry: b.pin.teeRegistry, teeL2Recipient: b.pin.teeL2Recipient }
	const parts = { factory: b.factory, registry: BOUND_ASP_REGISTRY }
	await checkLinkHub(core, await hubPreimage({ ...parts, ...b.pin }))
	const unchecked = (await treeHub(parts)).address.toString()
	return [
		`bound, hub: the enclave's hub check takes ${b.hub}, the hub deploy derives from the bound pin`,
		await refusalOf("bound, hub: the unchecked hub of the same factory", /S1_LINK_HUB/, async () =>
			checkLinkHub({ ...core, hub: unchecked }, await hubPreimage(parts)),
		),
	]
}

/** `run`'s refusal as `<what>: <first line>`; a return, or a refusal `expected` does not match, is a failure. */
async function refusalOf(what: string, expected: RegExp, run: () => Promise<unknown>): Promise<string> {
	let line: string | undefined
	try {
		await run()
	} catch (e) {
		line = firstLine(e)
	}
	if (line === undefined) throw new Error(`${what} was not refused`)
	if (!expected.test(line)) throw new Error(`${what} was refused for another reason: ${line}`)
	return `${what}: ${line}`
}

/** Deploy's binding refuses before any send: a registry pinning another image, another recipient, no tee section. */
async function bindingRefusals(c: Ctx, promoted: string): Promise<string[]> {
	const standalone = parseDeployment(JSON.parse(readFileSync(promoted, "utf8")))
	const bind = (d: typeof standalone, pcr0: Hex) => () => teeRegistryFor(forkMode(c), c.l1, d, pcr0)
	const otherRecipient = { ...standalone, expected: { ...standalone.expected, teeL2Recipient: HUB } } as typeof standalone
	const { tee: _tee, ...untied } = standalone
	return [
		await refusalOf("bind, committed image", /^pins: .*PCR0_HASH/, bind(standalone, committedPcr0())),
		await refusalOf("bind, another recipient", /^pins: .*L2_RECIPIENT/, bind(otherRecipient, RUN3_PCR0)),
		await refusalOf("bind, no tee section", /^enclave: .*binds the standalone registry/, bind(untied as typeof standalone, RUN3_PCR0)),
	]
}

/**
 * A bound file the schema refuses (no pin; a pin naming another registry), one `tee-register` and `cosign-settle`
 * refuse at the chain (a portal binding another registry than the file's tee; a recipient the registry does not pin),
 * and one verify-deployment's pin check refuses (a pin naming another image).
 */
async function fileRefusals(c: Ctx, s: Stack, b: BoundParts): Promise<string[]> {
	const register = (file: string) => () => teeRegister(registerArgv(c, file), RUN3_PCR0, c.env)
	const variant = (name: string, v: Variant) => boundDeployment(c, s, b, name, v)
	const unpinned = { teeRegistry: undefined, pcr0Hash: undefined, teeL2Recipient: undefined }
	const crossed = { factory: s.factory, portal: s.portal, hub: HUB, factoryTx: s.factoryTx }
	const before = ledgerRows(c).length
	const out = [
		await refusalOf(
			"file, no pin",
			/pins that registry, its PCR0 hash and its recipient/,
			register(variant("unpinned", { bridge: unpinned })),
		),
		await refusalOf(
			"file, another registry pinned",
			/is not the file's tee\.registry/,
			register(variant("other-pin", { bridge: { teeRegistry: s.registry } })),
		),
		await refusalOf(
			"tee-register, a portal binding another registry",
			/^pins: .*not the file's tee\.registry/,
			register(variant("crossed", { bridge: crossed })),
		),
		await refusalOf(
			"tee-register, another recipient",
			/^pins: .*L2_RECIPIENT/,
			register(variant("recipient", { bridge: { teeL2Recipient: HUB }, expected: { teeL2Recipient: HUB } })),
		),
	]
	const otherImage = variant("image", { bridge: { pcr0Hash: pcr0Hash(committedPcr0()) } })
	out.push(
		await refusalOf("verify-deployment, another image pinned", /^pins: .*PCR0_HASH/, () => checkedTeePin(c.l1, fullOf(otherImage))),
		...(await settleRefusals(c, s, b, variant("crossed", { bridge: crossed }), otherImage)),
	)
	if (ledgerRows(c).length !== before) throw new Error("a refused bound file wrote to the ledger")
	return out
}

/** `cosign-settle` refuses, before any send, a portal binding another registry than the file's and a pin naming another image. */
async function settleRefusals(c: Ctx, s: Stack, b: BoundParts, crossed: string, otherImage: string): Promise<string[]> {
	const first = { registry: s.registry, portal: s.portal, hub: HUB }
	const crossedExit = await settleArgv(c, crossed, s, first, 8, keccak256("0x63726f73736564"))
	const imageExit = await settleArgv(c, otherImage, s, b, 8, keccak256("0x696d616765"))
	return [
		await refusalOf("cosign-settle, a portal binding another registry", /^pins: .*not the file's tee\.registry/, () =>
			cosignSettle(crossedExit.argv, RUN3_PCR0, c.env),
		),
		await refusalOf("cosign-settle, another image pinned", /^pins: .*bridge\.pcr0Hash/, () =>
			cosignSettle(imageExit.argv, RUN3_PCR0, c.env),
		),
	]
}

const fullOf = (file: string): Full => parseDeployment(JSON.parse(readFileSync(file, "utf8"))) as Full
const registerArgv = (c: Ctx, file: string) => [file, "--attestation", attestationDir(c, "nitro-run3"), "--ledger", c.ledger, ...fork(c)]

/**
 * The bot's list key on the bound file: read as `bot` reads it on a fork, its config built as `bot` builds it, and
 * a record signed by the bot's own signer over this chain's head, recovered to the registry's `aspSigner`. The bot's
 * poster is not run: posting needs an Aztec node.
 */
async function listKeyCase(c: Ctx, d: Full): Promise<string[]> {
	const key = readListKey(d, forkMode(c), { env: c.env })
	if (key === undefined) throw new Error("the bound file's registry pins no ASP key")
	const run = standaloneBotRun(d, { poster: generateKey("l2"), intake: generateKey("l2"), aspSigner: key }, process.pid)
	const config = signerConfigOf(run.config, run.secrets)
	if (!config) throw new Error("the bot's config carries no ASP signer")
	const head = await c.l1.getBlock()
	const e = { number: head.number, hash: head.hash, timestamp: head.timestamp }
	const outcome = await new RecordSigner(config, () => {}).observe(
		{ aztecTime: head.timestamp, sequence: 1n, e, pool: POOL_LEAVES, poolRoot: buildLeanImt(POOL_LEAVES).root, birth: [3n] },
		0n,
	)
	if (!("signed" in outcome)) throw new Error(`the bot's signer skipped the record: ${outcome.skipped}`)
	const { record, signedAt, signature } = outcome.signed.signed
	const by = await recoverAddress({ hash: aspRecordDigestV1(config.binding, record, signedAt), signature })
	const signer = d.bridge.registryArgs?.aspSigner as Address
	if (!isAddressEqual(by, signer)) throw new Error(`the bot's record recovers to ${by}, not the registry's aspSigner ${signer}`)
	const other = {
		...d,
		bridge: { ...d.bridge, registryArgs: { ...d.bridge.registryArgs, aspSigner: privateKeyToAccount(anvilKey(8)).address } },
	}
	return [
		`list key: bot reads ${generationName(d)}'s list key from the scratch home; its signer signs a record at block ${head.number} that recovers to the registry's aspSigner ${signer} (not posted: posting needs an Aztec node)`,
		await refusalOf("list key, another registry's aspSigner", /^account: .*bridge\.registryArgs\.aspSigner/, async () =>
			readListKey(other as Full, forkMode(c), { env: c.env }),
		),
	]
}

/** The order on Sepolia after `deploy-tee-registry` and `tee-register`: bind, then register and settle through the bound portal. */
async function boundCases(c: Ctx, s: Stack, promoted: string): Promise<string[]> {
	const b = await boundGeneration(c, s, promoted)
	const out = [
		`bound: deploy's binding of the standalone ${b.registry} pins PCR0 hash ${b.pin.pcr0Hash} and recipient ${b.pin.teeL2Recipient}; its factory ${b.factory} creates ${b.portal}`,
		...(await hubLinkCases(b)),
		...(await bindingRefusals(c, promoted)),
	]
	const file = boundDeployment(c, s, b, "file")
	const d = fullOf(file)
	const pinned = await checkedTeePin(c.l1, d)
	if (!pinned || !isAddressEqual(pinned.registry, b.registry))
		throw new Error("verify-deployment's pin check read no standalone registry")
	out.push(`bound: verify-deployment's pin check holds ${pinned.registry}, ${pinned.certManager} and ${pinned.nitroValidator}`)
	const rows = ledgerRows(c).length
	if ((await teeRegister(registerArgv(c, file), RUN3_PCR0, c.env)) !== 0 || ledgerRows(c).length !== rows)
		throw new Error("tee-register through the bound portal sent something for a registered key")
	out.push("bound: tee-register reaches the standalone registry through the bound portal; run 3 already registered, nothing sent")
	out.push(...(await fileRefusals(c, s, b)))
	out.push(`bound, settle: ${await settled(c, file, s, b, 7, keccak256("0x626f756e64"))}`)
	out.push(...(await listKeyCase(c, d)))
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
		const out = await registerCases(ctx, file, s)
		const standalone = await standaloneCases(ctx, s)
		out.push(...standalone.out, ...(await settleCase(ctx, file, s)), ...(await boundCases(ctx, s, standalone.promoted)))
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
