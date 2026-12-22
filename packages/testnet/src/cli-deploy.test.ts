// deploy checks the forge build before the enclave registry, and verify-deployment holds the factory's creation to the
// committed code, so the enclave-registry, moved-node and factory-creation cases run only beside the committed build:
// CI's forge job runs the file whole, after the creation-code test has held the build to its pins.
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { concat, encodeAbiParameters, maxUint256, parseAbiParameters, toEventSelector, toFunctionSelector } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import { l2AddressOf } from "./accounts"
import { buildMismatch, forgeArtifact } from "./creation"
import { generateKey } from "./keyfile"
import { loopback } from "./network"
import { NODE_INFO, nodeInfo } from "./rehearse/node-stub"
import { scratchHome } from "./test-support"

const OWN = JSON.parse(readFileSync(fileURLToPath(new URL("../deployments/testnet-own.json", import.meta.url)), "utf8"))
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as const
const asWord = (a: string) => `0x${a.slice(2).padStart(64, "0")}`
const [FACTORY, IMPLEMENTATION, REGISTRY, TEE] = [addr(18), addr(50), addr(51), addr(52)]

/**
 * The calls the stack generation answers: its implementation, that implementation's enclave registry, and that
 * registry's verdict on any key it logged.
 */
const READS: Record<string, string> = {
	[`${FACTORY}:${toFunctionSelector("IMPLEMENTATION()")}`]: asWord(IMPLEMENTATION),
	[`${IMPLEMENTATION}:${toFunctionSelector("TEE_REGISTRY()")}`]: asWord(REGISTRY),
	[`${REGISTRY}:${toFunctionSelector("isTeeRegistered(address)")}`]: word(1),
}

/** The registry's log of a key `TEE` added. */
const TEE_ADDED = {
	address: REGISTRY,
	topics: [toEventSelector("TEEAdded(address,bytes32,bytes32,bytes32,bytes32,bytes32,uint256)"), asWord(TEE)],
	data: `0x${"0".repeat(64 * 6)}`,
	blockNumber: "0x1",
}

// A loopback chain 31337 whose registry logged no key unless a test overrides it; anything it is not told errors. `seen`
// records every method.
let server: Server
let rpc: string
const seen: string[] = []
/** A test's own answers by method, over the defaults; a function is asked on each call. */
const overrides: Record<string, unknown> = {}
type Call = { id: number; method: string; params?: [{ to?: string; data?: string }] }
function answer({ id, method, params }: Call) {
	seen.push(method)
	const call = params?.[0]
	const answers: Record<string, unknown> = {
		eth_chainId: "0x7a69",
		eth_blockNumber: "0x10",
		eth_getLogs: [],
		eth_call: call?.to && call.data ? READS[`${call.to.toLowerCase()}:${call.data.slice(0, 10)}`] : undefined,
		[NODE_INFO]: nodeInfo({ ...OWN.network, l1ChainId: 31337 }),
	}
	const over = overrides[method]
	const result = typeof over === "function" ? over(call) : (over ?? answers[method])
	return result === undefined ? { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } } : { jsonrpc: "2.0", id, result }
}
beforeAll(async () => {
	server = createServer((req, res) => {
		let body = ""
		req.on("data", (b) => (body += b))
		req.on("end", () => {
			// The Aztec node client sends a batch of one; viem sends single calls.
			const call = JSON.parse(body) as Call | Call[]
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify(Array.isArray(call) ? call.map(answer) : answer(call)))
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const [DEPLOY, VERIFY] = [new URL("./cli/deploy.ts", import.meta.url), new URL("./cli/verify-deployment.ts", import.meta.url)]

/** The CLI at `cli` with `home` as `$HOME`, stdin closed, and no rehearsal key in its environment but `keys`. */
function run(cli: URL, args: string[], home: string, keys: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [fileURLToPath(cli), ...args], {
			env: { PATH: process.env.PATH, HOME: home, PP_TESTNET_SCRATCH_HOME: join(home, "fork-keys"), ...keys },
			stdio: ["ignore", "pipe", "pipe"],
		})
		let out = ""
		child.stdout.on("data", (b) => (out += b))
		child.stderr.on("data", (b) => (out += b))
		child.on("error", reject)
		child.on("close", (code) => resolve({ code, out }))
	})
}

/** The ASP key and window a test file's registry takes; no committed file names one. */
const ASP = { aspSigner: addr(0xa5a5), aspWindowSec: 900 }
const POOL = { poolVault: addr(11), entrypoint: addr(12), aspRegistry: addr(13), keystore: addr(14), asset: addr(15) }

const BRIDGE = {
	factory: FACTORY,
	portal: addr(19),
	hub: word(20),
	token: word(21),
	registry: word(22),
	deployBlock: "2",
	decimals: 6,
	nameWord: word(25),
	symbolWord: word(26),
}

/** A stack manifest under `home` whose generation's factory is `FACTORY`, as `--rehearse` reads it. */
function stackManifest(home: string): string {
	const pool = { ...POOL, deployBlock: "1", aspApiUrl: loopback(OWN.network.aspPort) }
	const path = join(home, "stack.json")
	writeFileSync(path, JSON.stringify({ version: 1, chainId: 31337, l1Rpc: rpc, aztecNode: rpc, pool, bridge: BRIDGE }))
	return path
}

describe("deploy's registry inputs", () => {
	it("refuses a file without the ASP key and window before any chain read", async () => {
		const home = scratchHome()
		const { bridge: _committed, ...target } = OWN
		const { lifetimeCap: _cap, ...expected } = OWN.expected
		const network = { ...OWN.network, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc }
		const file = join(home, "unset-asp.json")
		writeFileSync(file, JSON.stringify({ ...target, network, expected, pool: { ...OWN.pool, ...POOL } }))
		seen.length = 0
		const r = await run(DEPLOY, [file, "--rehearse", stackManifest(home)], home)
		expect([r.code, /refused: expected: expected\.aspSigner and expected\.aspWindowSec are not set/.test(r.out)], r.out).toEqual([
			2,
			true,
		])
		expect(seen).toEqual([])
	}, 60_000)

	it("refuses a file without a pool section, or on another mode's transport, before its unset ASP key and window", async () => {
		const home = scratchHome()
		const { bridge: _committed, pool: _pool, ...target } = OWN
		const { lifetimeCap: _cap, ...expected } = OWN.expected
		const network = { ...OWN.network, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc }
		const [poolless, sepolia] = [join(home, "poolless.json"), join(home, "sepolia.json")]
		writeFileSync(poolless, JSON.stringify({ ...target, network, expected }))
		writeFileSync(sepolia, JSON.stringify({ ...target, expected, pool: { ...OWN.pool, ...POOL } }))
		seen.length = 0
		const [r1, r2] = await Promise.all([poolless, sepolia].map((f) => run(DEPLOY, [f, "--rehearse", stackManifest(home)], home)))
		expect([r1?.code, /deployment file has no pool section/.test(r1?.out ?? "")], r1?.out).toEqual([1, true])
		expect(
			[r2?.code, /refused: transport: the file names chain 11155111, this mode signs on 31337/.test(r2?.out ?? "")],
			r2?.out,
		).toEqual([2, true])
		expect(seen).toEqual([])
	}, 60_000)
})

describe("deploy's enclave registry", () => {
	it.skipIf(buildMismatch() !== undefined)(
		"refuses a rehearsal whose stack generation binds a registry holding no key, before reading one",
		async () => {
			const home = scratchHome()
			const network = { ...OWN.network, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc }
			const { bridge: _committed, ...target } = OWN
			const { lifetimeCap: _cap, ...unset } = OWN.expected
			const expected = { ...unset, ...ASP }
			const file = join(home, "stack-deploy.json")
			writeFileSync(file, JSON.stringify({ ...target, network, expected, pool: { ...OWN.pool, ...POOL } }))
			seen.length = 0
			const r = await run(DEPLOY, [file, "--rehearse", stackManifest(home)], home)
			expect(
				[
					r.code,
					/refused: enclave: the enclave registry 0x0+33 holds no registered key/.test(r.out),
					r.out.includes("(after the key read)"),
				],
				r.out,
			).toEqual([2, true, false])
			expect([seen.includes("eth_getLogs"), seen.filter((m) => m.startsWith("eth_send"))]).toEqual([true, []])
		},
		60_000,
	)
})

describe("deploy's node", () => {
	it.skipIf(buildMismatch() !== undefined)(
		"refuses a node whose answer left the file's rollup after its guard read, before the deployer's PXE starts",
		async () => {
			const home = scratchHome()
			// Anvil's first well-known key: a local-stack rehearsal's L1 deployer key must be one of anvil's.
			const l1Key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
			const l2Secret = generateKey("l2")
			const network = { ...OWN.network, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc }
			const { bridge: _committed, ...target } = OWN
			const { lifetimeCap: _cap, ...unset } = OWN.expected
			const expected = { ...unset, ...ASP, l1Deployer: privateKeyToAccount(l1Key).address, l2Deployer: await l2AddressOf(l2Secret) }
			const file = join(home, "moved-node.json")
			writeFileSync(file, JSON.stringify({ ...target, network, expected, pool: { ...OWN.pool, ...POOL } }))
			const info = nodeInfo({ ...OWN.network, l1ChainId: 31337 })
			const moved = { ...info, l1ContractAddresses: { ...info.l1ContractAddresses, rollupAddress: addr(53) } }
			Object.assign(overrides, {
				eth_getLogs: [TEE_ADDED],
				// The node guard's read answers the file's rollup; every later read another.
				[NODE_INFO]: () => (seen.filter((m) => m === NODE_INFO).length > 1 ? moved : info),
			})
			onTestFinished(() => {
				for (const k of Object.keys(overrides)) delete overrides[k]
			})
			seen.length = 0
			const r = await run(DEPLOY, [file, "--rehearse", stackManifest(home)], home, {
				PP_REHEARSE_L1_DEPLOYER_KEY: l1Key,
				PP_REHEARSE_L2_DEPLOYER_SECRET: l2Secret,
			})
			const refusal = `refused: node: the node's rollup ${addr(53)} is not the approved ${OWN.network.rollup.toLowerCase()}`
			expect([r.code, r.out.includes(refusal)], r.out).toEqual([2, true])
			expect([seen.filter((m) => m.startsWith("aztec_")), seen.filter((m) => m.startsWith("eth_send"))]).toEqual([
				[NODE_INFO, NODE_INFO],
				[],
			])
		},
		60_000,
	)
})

describe("verify-deployment's factory check", () => {
	it.skipIf(buildMismatch() !== undefined)(
		"refuses a factory created with another TEE registry than the bridge pins",
		async () => {
			const home = scratchHome()
			const tee = { registry: addr(40), certManager: addr(41), nitroValidator: addr(42), deployBlock: "1" }
			const pin = { teeRegistry: tee.registry, pcr0Hash: word(43), teeL2Recipient: word(44) }
			const network = { ...OWN.network, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc }
			const expected = { ...OWN.expected, teeL2Recipient: pin.teeL2Recipient }
			const pool = { ...POOL, deployBlock: "1", aspApiUrl: loopback(OWN.network.aspPort) }
			const bridge = { ...BRIDGE, factoryTx: word(23), ...pin }
			const file = join(home, "pinned.json")
			writeFileSync(file, JSON.stringify({ ...OWN, network, expected, pool, bridge, tee }))
			// The committed factory, created with every argument the file names but its TEE registry.
			const code = JSON.parse(readFileSync(forgeArtifact("PortalFactory"), "utf8")).bytecode.object
			const args = encodeAbiParameters(parseAbiParameters("address, bytes32, address, address, address"), [
				network.l1Registry,
				bridge.hub,
				pool.poolVault,
				addr(45),
				expected.guardian,
			])
			const poolReads: Record<string, string> = {
				[`${POOL.entrypoint}:${toFunctionSelector("poolVault()")}`]: asWord(POOL.poolVault),
				[`${POOL.poolVault}:${toFunctionSelector("aspRegistry()")}`]: asWord(POOL.aspRegistry),
				[`${POOL.poolVault}:${toFunctionSelector("keystore()")}`]: asWord(POOL.keystore),
				[`${POOL.entrypoint}:${toFunctionSelector("assets(address)")}`]: encodeAbiParameters(
					parseAbiParameters("bool, uint256, uint256, uint256"),
					[true, 1n, 0n, maxUint256],
				),
			}
			const created = { blockNumber: "0x2", from: expected.l1Deployer, to: null }
			Object.assign(overrides, {
				eth_call: (c: { to: string; data: string }) => poolReads[`${c.to.toLowerCase()}:${c.data.slice(0, 10)}`],
				eth_getCode: "0x",
				eth_getLogs: [
					{ address: POOL.poolVault, topics: [toEventSelector("Initialized(uint64)")], data: word(1), blockNumber: "0x1" },
				],
				eth_getTransactionByHash: { ...created, hash: bridge.factoryTx, input: concat([code, args]) },
				eth_getTransactionReceipt: { ...created, transactionHash: bridge.factoryTx, contractAddress: FACTORY, logs: [] },
			})
			onTestFinished(() => {
				for (const k of Object.keys(overrides)) delete overrides[k]
			})
			const r = await run(VERIFY, [file, "--rehearse", stackManifest(home)], home)
			const refusal = new RegExp(`^failed: factory tee registry: ${addr(45)}, the file names ${tee.registry}$`, "im")
			expect([r.code, refusal.test(r.out)], r.out).toEqual([1, true])
		},
		60_000,
	)
})
