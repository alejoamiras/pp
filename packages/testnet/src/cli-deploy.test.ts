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
import { treeTokenClassId } from "./class-pins"
import { buildMismatch, forgeArtifact } from "./creation"
import { generateKey } from "./keyfile"
import { loopback } from "./network"
import { NODE_INFO, nodeInfo } from "./rehearse/node-stub"
import { scratchHome } from "./test-support"

const committed = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../deployments/${name}`, import.meta.url)), "utf8"))
const OWN = committed("testnet-own.json")
/** The LabelledToken class this tree builds, which `deploy` creates and so requires the file to name. */
let TREE_CLASS: string
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const
const word = (n: number | bigint) => `0x${n.toString(16).padStart(64, "0")}` as const
const asWord = (a: string) => `0x${a.slice(2).padStart(64, "0")}`
const [FACTORY, IMPLEMENTATION, REGISTRY, TEE] = [addr(18), addr(50), addr(51), addr(52)]
/** The pin the local stack records for its generation's registry, which that registry holds and a rehearsal binds. */
const STACK_PIN = { teeRegistry: REGISTRY, pcr0Hash: `0x${"5e".repeat(32)}`, teeL2Recipient: `0x${"0d".repeat(32)}` }
const POOL = { poolVault: addr(11), entrypoint: addr(12), aspRegistry: addr(13), keystore: addr(14), asset: addr(15), deployBlock: "1" }
const N = OWN.network
const read = (to: string, signature: string) => `${to.toLowerCase()}:${toFunctionSelector(signature)}`

/**
 * The calls the stack generation answers: its implementation, that implementation's enclave registry, and that
 * registry's verdict on any key it logged and the pin it holds.
 */
const READS: Record<string, string> = {
	[`${FACTORY}:${toFunctionSelector("IMPLEMENTATION()")}`]: asWord(IMPLEMENTATION),
	[`${IMPLEMENTATION}:${toFunctionSelector("TEE_REGISTRY()")}`]: asWord(REGISTRY),
	[`${REGISTRY}:${toFunctionSelector("isTeeRegistered(address)")}`]: word(1),
	[`${REGISTRY}:${toFunctionSelector("L2_RECIPIENT()")}`]: STACK_PIN.teeL2Recipient,
	[`${REGISTRY}:${toFunctionSelector("PCR0_HASH()")}`]: STACK_PIN.pcr0Hash,
	[`${REGISTRY}:${toFunctionSelector("TEE_CERT_MANAGER()")}`]: asWord(addr(54)),
	[`${REGISTRY}:${toFunctionSelector("TEE_NITRO_VALIDATOR()")}`]: asWord(addr(55)),
	// The file's pool as its own deploy sets it up, and the file's rollup as the L1 registry names it.
	[read(POOL.entrypoint, "poolVault()")]: asWord(POOL.poolVault),
	[read(POOL.poolVault, "aspRegistry()")]: asWord(POOL.aspRegistry),
	[read(POOL.poolVault, "keystore()")]: asWord(POOL.keystore),
	[read(OWN.pool.accessRouter, "hasRole(bytes32,address)")]: word(1),
	[read(POOL.entrypoint, "assets(address)")]: encodeAbiParameters(parseAbiParameters("bool, uint256, uint256, uint256"), [
		true,
		1n,
		0n,
		maxUint256,
	]),
	[read(N.l1Registry, "getCanonicalRollup()")]: asWord(N.rollup),
	[read(N.rollup, "getInbox()")]: asWord(N.inbox),
	[read(N.rollup, "getOutbox()")]: asWord(N.outbox),
	[read(N.rollup, "getVersion()")]: word(BigInt(N.rollupVersion)),
}
const POOL_CONTRACTS = [POOL.poolVault, POOL.keystore, POOL.entrypoint]
/** The vault's initialization, in `POOL.deployBlock`. */
const INITIALIZED = { address: POOL.poolVault, topics: [toEventSelector("Initialized(uint64)")], data: word(1), blockNumber: "0x1" }

/** The registry's log of a key `TEE` added. */
const TEE_ADDED = {
	address: REGISTRY,
	topics: [toEventSelector("TEEAdded(address,bytes32,bytes32,bytes32,bytes32,bytes32,uint256)"), asWord(TEE)],
	data: `0x${"0".repeat(64 * 6)}`,
	blockNumber: "0x1",
}

// A loopback chain 31337 whose registry logged no key unless a test overrides it; anything it is not told errors. `seen`
// records every method, `logsFrom` every log filter's address. Under `/send` it is a file's separate send endpoint.
let server: Server
let rpc: string
const seen: string[] = []
const logsFrom: string[] = []
/** A test's own answers by method, over the defaults, for every path or for `/send` alone; a function is asked on each call. */
const overrides: Record<string, unknown> = {}
const sendOverrides: Record<string, unknown> = {}
type Call = { id: number; method: string; params?: [{ to?: string; data?: string; address?: string } | string] }
/** `READS` with `answers` over it, as a test's `eth_call` override. */
const reads = (answers: Record<string, string>) => (c: { to: string; data: string }) =>
	({ ...READS, ...answers })[`${c.to.toLowerCase()}:${c.data.slice(0, 10)}`]
function answer({ id, method, params }: Call, path: string) {
	seen.push(method)
	const first = params?.[0]
	const call = typeof first === "object" ? first : undefined
	if (method === "eth_getLogs") logsFrom.push(String(call?.address).toLowerCase())
	const answers: Record<string, unknown> = {
		eth_chainId: "0x7a69",
		eth_blockNumber: "0x10",
		eth_getBlockByNumber: { number: "0x10", hash: word(0x10), parentHash: word(0xf), timestamp: "0x1", transactions: [] },
		eth_getCode: typeof first === "string" && POOL_CONTRACTS.includes(first.toLowerCase() as never) ? "0x" : undefined,
		eth_getLogs: call?.address?.toLowerCase() === POOL.poolVault ? [INITIALIZED] : [],
		eth_call: call?.to && call.data ? reads({})(call as { to: string; data: string }) : undefined,
		[NODE_INFO]: nodeInfo({ ...OWN.network, l1ChainId: 31337 }),
	}
	const over = (path === "/send" && method in sendOverrides ? sendOverrides : overrides)[method]
	const result = typeof over === "function" ? over(call) : (over ?? answers[method])
	return result === undefined ? { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } } : { jsonrpc: "2.0", id, result }
}
/** `o` over the stub's answers, on every path or on the send endpoint's alone, until the test ends. */
function override(o: Record<string, unknown>, on: "all" | "send" = "all"): void {
	Object.assign(on === "send" ? sendOverrides : overrides, o)
	onTestFinished(() => {
		for (const k of Object.keys(overrides)) delete overrides[k]
		for (const k of Object.keys(sendOverrides)) delete sendOverrides[k]
	})
}
beforeAll(async () => {
	server = createServer((req, res) => {
		let body = ""
		req.on("data", (b) => (body += b))
		req.on("end", () => {
			// The Aztec node client sends a batch of one; viem sends single calls.
			const call = JSON.parse(body) as Call | Call[]
			res.setHeader("content-type", "application/json")
			const path = req.url ?? "/"
			res.end(JSON.stringify(Array.isArray(call) ? call.map((c) => answer(c, path)) : answer(call, path)))
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	TREE_CLASS = await treeTokenClassId()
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

/** The ASP key and window these tests add to testnet-own.json, which names neither. */
const ASP = { aspSigner: addr(0xa5a5), aspWindowSec: 900 }

/** The own file on the stub's chain without its bridge, as a deployable one: the ASP pair and this tree's class. */
function deployFile(home: string, name: string, expected: Record<string, unknown> = {}, endpoints: object = {}): string {
	const { bridge: _committed, ...target } = OWN
	const { lifetimeCap: _cap, ...unset } = OWN.expected
	const network = { ...N, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc, ...endpoints }
	const file = join(home, name)
	writeFileSync(
		file,
		JSON.stringify({
			...target,
			network,
			expected: { ...unset, ...ASP, tokenClassId: TREE_CLASS, ...expected },
			pool: { ...OWN.pool, ...POOL },
		}),
	)
	return file
}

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
	const pool = { ...POOL, aspApiUrl: loopback(OWN.network.aspPort) }
	const path = join(home, "stack.json")
	writeFileSync(
		path,
		JSON.stringify({ version: 1, chainId: 31337, l1Rpc: rpc, aztecNode: rpc, pool, bridge: { ...BRIDGE, ...STACK_PIN } }),
	)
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

	it("refuses a file that keeps an older generation's token class before any chain read, and lets this tree's class through", async () => {
		const home = scratchHome()
		// Made as a new generation's file is: an earlier one's (g7's), its bridge dropped, its token class left as it was.
		const g7 = committed("testnet-own-g7.json")
		const { bridge: _committed, ...target } = g7
		const { lifetimeCap: _cap, ...kept } = g7.expected
		const network = { ...g7.network, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc }
		const pool = { ...g7.pool, ...POOL }
		const [older, tree] = [join(home, "older-class.json"), join(home, "tree-class.json")]
		writeFileSync(older, JSON.stringify({ ...target, network, pool, expected: { ...kept, ...ASP } }))
		writeFileSync(tree, JSON.stringify({ ...target, network, pool, expected: { ...kept, ...ASP, tokenClassId: TREE_CLASS } }))
		expect(BigInt(kept.tokenClassId)).not.toBe(BigInt(TREE_CLASS))
		seen.length = 0
		const r = await run(DEPLOY, [older, "--rehearse", stackManifest(home)], home)
		const refusal = `refused: class: expected.tokenClassId ${kept.tokenClassId} is not this tree's LabelledToken class ${TREE_CLASS}, the class deploy creates`
		expect([r.code, r.out.includes(refusal)], r.out).toEqual([2, true])
		expect(seen).toEqual([])
		const through = await run(DEPLOY, [tree, "--rehearse", stackManifest(home)], home)
		expect([through.out.includes("refused: class"), seen.includes("eth_chainId")], through.out).toEqual([false, true])
	}, 60_000)
})

describe("deploy's enclave registry", () => {
	it.skipIf(buildMismatch() !== undefined)(
		"refuses a rehearsal whose stack generation binds a registry holding no key, before reading one",
		async () => {
			const home = scratchHome()
			const file = deployFile(home, "stack-deploy.json")
			seen.length = 0
			logsFrom.length = 0
			const r = await run(DEPLOY, [file, "--rehearse", stackManifest(home)], home)
			expect(
				[
					r.code,
					/refused: enclave: the enclave registry 0x0+33 holds no registered key/.test(r.out),
					r.out.includes("(after the key read)"),
				],
				r.out,
			).toEqual([2, true, false])
			expect([logsFrom.includes(REGISTRY), seen.filter((m) => m.startsWith("eth_send"))]).toEqual([true, []])
		},
		60_000,
	)
})

describe("deploy's pool and rollup, which verify-deployment holds it to", () => {
	it.skipIf(buildMismatch() !== undefined)(
		"refuses a pool whose entrypoint routes to another vault, before any key is read",
		async () => {
			const home = scratchHome()
			const file = deployFile(home, "other-vault.json")
			override({ eth_call: reads({ [read(POOL.entrypoint, "poolVault()")]: asWord(addr(99)) }) })
			const r = await run(DEPLOY, [file, "--rehearse", stackManifest(home)], home)
			const refusal = `refused: pool: entrypoint.poolVault: ${addr(99)}, the file names ${POOL.poolVault}`
			expect([r.code, r.out.includes(refusal), r.out.includes("(after the key read)")], r.out).toEqual([2, true, false])
		},
		60_000,
	)

	it.skipIf(buildMismatch() !== undefined)(
		"refuses a send endpoint whose registry names another rollup than the read endpoint's, before any key is read",
		async () => {
			const home = scratchHome()
			const file = deployFile(home, "send-rollup.json", {}, { l1SendRpc: `${rpc}/send` })
			override({ eth_call: reads({ [read(N.l1Registry, "getCanonicalRollup()")]: asWord(addr(53)) }) }, "send")
			const r = await run(DEPLOY, [file, "--rehearse", stackManifest(home)], home)
			const refusal = `refused: rollup: registry.getCanonicalRollup: ${addr(53)}, expected ${N.rollup}`
			expect([r.code, r.out.includes(refusal), r.out.includes("(after the key read)")], r.out).toEqual([2, true, false])
		},
		60_000,
	)

	it.skipIf(buildMismatch() !== undefined)(
		"refuses a registry whose canonical rollup is not the file's, before any key is read",
		async () => {
			const home = scratchHome()
			const file = deployFile(home, "other-rollup.json")
			override({ eth_call: reads({ [read(N.l1Registry, "getCanonicalRollup()")]: asWord(addr(53)) }) })
			const r = await run(DEPLOY, [file, "--rehearse", stackManifest(home)], home)
			const refusal = `refused: rollup: registry.getCanonicalRollup: ${addr(53)}, expected ${N.rollup}`
			expect([r.code, r.out.includes(refusal), r.out.includes("(after the key read)")], r.out).toEqual([2, true, false])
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
			const file = deployFile(home, "moved-node.json", {
				l1Deployer: privateKeyToAccount(l1Key).address,
				l2Deployer: await l2AddressOf(l2Secret),
			})
			const info = nodeInfo({ ...N, l1ChainId: 31337 })
			const moved = { ...info, l1ContractAddresses: { ...info.l1ContractAddresses, rollupAddress: addr(53) } }
			override({
				eth_getLogs: (c: { address?: string }) => (c.address?.toLowerCase() === POOL.poolVault ? [INITIALIZED] : [TEE_ADDED]),
				// The node guard's read answers the file's rollup; every later read another.
				[NODE_INFO]: () => (seen.filter((m) => m === NODE_INFO).length > 1 ? moved : info),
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
			const pool = { ...POOL, aspApiUrl: loopback(OWN.network.aspPort) }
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
			const created = { blockNumber: "0x2", from: expected.l1Deployer, to: null }
			override({
				eth_getTransactionByHash: { ...created, hash: bridge.factoryTx, input: concat([code, args]) },
				eth_getTransactionReceipt: { ...created, transactionHash: bridge.factoryTx, contractAddress: FACTORY, logs: [] },
			})
			const r = await run(VERIFY, [file, "--rehearse", stackManifest(home)], home)
			const refusal = new RegExp(`^failed: factory tee registry: ${addr(45)}, the file names ${tee.registry}$`, "im")
			expect([r.code, refusal.test(r.out)], r.out).toEqual([1, true])
		},
		60_000,
	)
})
