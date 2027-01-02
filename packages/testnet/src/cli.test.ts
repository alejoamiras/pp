import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Fr } from "@aztec-labs/aztec.js/fields"
import { ProtocolContractAddress } from "@aztec-labs/aztec.js/protocol"
import { ANVIL_CLIENT_VERSION } from "@pp/sepolia-fork/anvil"
import { encodeAbiParameters, type Hex, maxUint256, toFunctionSelector } from "viem"
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import { FEE_FLOOR_WEI, needOf, pauseHeadroomShort } from "./funding"
import { isKeyValue, KEY_NAMES, keyFilePath, listKeyPath } from "./keyfile"
import { loopback } from "./network"
import { forgeBin } from "./forge"
import { foundryDigest } from "@pp/pp-env/toolchain"
import { committedClassIds } from "./pins"
import { NODE_INFO, nodeInfo } from "./rehearse/node-stub"
import { configuredTarget, MADE_BY_AN_EARLIER_TREE } from "./schema"
import { initLedger } from "./sepolia-spend"
import { scratchHome, writeKeyFile } from "./test-support"
import { AFTER_KEY_READ } from "./errors"

const CLI = fileURLToPath(new URL("./cli/", import.meta.url))
const template = (name: string) =>
	JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}.template.json`, import.meta.url)), "utf8"))
const OWN = template("testnet-own")
const POOL1 = template("testnet-pool1")

type Run = { code: number | null; out: string }

/**
 * The pinned forge on this host (`PP_FORGE`, the tools cache, else a `forge` on PATH), which `deploy-pool`
 * hashes before it reads a key: its refusals past that check are tested only beside it, and skip without it
 * unless `PP_TESTNET_PINNED_FORGE=required`.
 */
const sha256Of = (p: string): string | undefined => {
	try {
		return createHash("sha256").update(readFileSync(p)).digest("hex")
	} catch {
		// A path that cannot be read as a file, such as a directory named forge, is not the pinned forge.
		return undefined
	}
}
const PINNED_FORGE = [forgeBin(), ...(process.env.PATH ?? "").split(delimiter).map((d) => join(d, "forge"))].find(
	(p) => p !== undefined && existsSync(p) && sha256Of(p) === foundryDigest("forge"),
)
if (!PINNED_FORGE && process.env.PP_TESTNET_PINNED_FORGE === "required") throw new Error("no pinned forge on this host")

/**
 * A fork run's scratch key home inside `home`, which is the child's `$HOME`: a fork run refuses `$HOME`'s
 * key file. Children get a fresh `$HOME` because Bun's `os.homedir()` follows `HOME` only at startup.
 */
const forkKeys = (home: string) => join(home, "fork-keys")

/**
 * Runs a CLI with `home` as `$HOME` and {@link forkKeys} as its scratch key home, stdin closed; async, so
 * this process keeps serving the fake L1. An `extra` value of `undefined` unsets that variable.
 */
/** Every run checks that a refusal it printed after its key read is one {@link AFTER_KEY_READ} lists. */
const cli = async (
	name: string,
	args: string[],
	home: string,
	extra: Record<string, string | undefined> = {},
	preload?: string,
): Promise<Run> => {
	const r = await script(join(CLI, `${name}.ts`), args, home, extra, preload)
	const after = [...r.out.matchAll(/^refused: ([a-z-]+): .* \(after the key read\)$/gm)].map((m) => m[1])
	expect(
		after.filter((g) => !(AFTER_KEY_READ as readonly string[]).includes(g as string)),
		`${name}: ${r.out}`,
	).toEqual([])
	return r
}

function script(
	path: string,
	args: string[],
	home: string,
	extra: Record<string, string | undefined> = {},
	preload?: string,
): Promise<Run> {
	const env = { PATH: process.env.PATH, HOME: home, PP_TESTNET_SCRATCH_HOME: forkKeys(home), ...extra }
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [...(preload ? ["--preload", preload] : []), path, ...args], {
			env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)),
			stdio: ["ignore", "pipe", "pipe"],
		})
		let out = ""
		child.stdout.on("data", (b) => (out += b))
		child.stderr.on("data", (b) => (out += b))
		child.on("error", reject)
		child.on("close", (code) => resolve({ code, out }))
	})
}

const leaks = (out: string, values: readonly string[]) =>
	values.filter((v) => out.toLowerCase().includes(v.toLowerCase().replace(/^0x/, "")))

// A loopback L1 that answers what the guards and `fund` read before a key is used, and the entrypoint's
// asset config at a vetting fee of 1.5%; anything else errors. `seen` records every method asked.
let server: Server
let rpc: string
// An answer is a value, or a function of the call's params.
const answers: Record<string, unknown> = {}
const seen: string[] = []
/** Each eth_getTransactionCount: the host it was sent to (the endpoint) and its block parameter, `hash` for a block hash. */
const counts: string[] = []
const ASSETS = toFunctionSelector("assets(address)")
const BALANCE_OF = toFunctionSelector("balanceOf(address)")
const ASSET_CONFIG = encodeAbiParameters(
	[{ type: "bool" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
	[true, 1n, 150n, maxUint256],
)
type Call = { id: number; method: string; params?: [{ data?: string }] }
function answerCall({ id, method, params }: Call, host = "") {
	seen.push(method)
	const at = (params as unknown[] | undefined)?.[1]
	if (method === "eth_getTransactionCount") counts.push(`${host.split(":")[0]} ${typeof at === "object" ? "hash" : at}`)
	const answer = answers[method]
	const call = params?.[0] as { to?: string; data?: string } | undefined
	const result =
		method === "eth_call" && call?.data?.startsWith(ASSETS)
			? ASSET_CONFIG
			: typeof answer === "function"
				? (answer as (p: unknown) => unknown)(params)
				: (answer ?? (method === "eth_call" ? feeRead(call) : undefined))
	return result === undefined ? { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } } : { jsonrpc: "2.0", id, result }
}
beforeAll(async () => {
	Object.assign(answers, {
		web3_clientVersion: ANVIL_CLIENT_VERSION,
		eth_chainId: "0xaa36a7",
		eth_blockNumber: "0x10",
		eth_getBalance: "0x56bc75e2d63100000",
		eth_getTransactionCount: "0x0",
		eth_estimateGas: "0x5208",
		eth_maxPriorityFeePerGas: "0x3b9aca00",
		eth_gasPrice: "0x77359400",
		// The next base fee 0.1 gwei and 0.5 gwei tips: every send and estimate is priced at 0.7 gwei, under the 1 gwei cap.
		eth_feeHistory: { oldestBlock: "0x1", baseFeePerGas: ["0x5f5e100", "0x5f5e100"], gasUsedRatio: [1], reward: [["0x1dcd6500"]] },
		eth_getBlockByNumber: {
			number: "0x10",
			hash: `0x${"1".repeat(64)}`,
			timestamp: "0x1",
			baseFeePerGas: "0x3b9aca00",
			transactions: [],
		},
	})
	server = createServer((req, res) => {
		let body = ""
		req.on("data", (b) => (body += b))
		req.on("end", () => {
			// The Aztec node client sends a batch of one; viem sends single calls.
			const call = JSON.parse(body) as Call | Call[]
			res.setHeader("content-type", "application/json")
			const host = req.headers.host ?? ""
			res.end(JSON.stringify(Array.isArray(call) ? call.map((c) => answerCall(c, host)) : answerCall(call, host)))
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

/** The fee contracts fund-sponsor reads before a key is used, answering only at their own addresses so no other CLI sees them. */
const [FEE_PORTAL, FEE_ASSET, FEE_HANDLER] = [addr(40), addr(41), addr(42)]
const asWord = (h: string) => `0x${h.slice(2).toLowerCase().padStart(64, "0")}`
const FEE_READS: Record<string, string> = Object.fromEntries(
	(
		[
			[OWN.network.rollup, "getFeeAssetPortal()", asWord(FEE_PORTAL)],
			[OWN.network.rollup, "getFeeAsset()", asWord(FEE_ASSET)],
			[FEE_PORTAL, "UNDERLYING()", asWord(FEE_ASSET)],
			[FEE_PORTAL, "INBOX()", asWord(OWN.network.inbox)],
			[FEE_PORTAL, "L2_TOKEN_ADDRESS()", asWord(ProtocolContractAddress.FeeJuice.toString())],
			[FEE_PORTAL, "ROLLUP()", asWord(OWN.network.rollup)],
			[FEE_PORTAL, "VERSION()", word(OWN.network.rollupVersion)],
			[FEE_HANDLER, "FEE_ASSET()", asWord(FEE_ASSET)],
			[FEE_HANDLER, "mintAmount()", word(1000)],
			[FEE_ASSET, "minters(address)", word(1)],
			[FEE_ASSET, "balanceOf(address)", word(0)],
			[FEE_ASSET, "allowance(address,address)", word(0)],
		] as const
	).map(([to, fn, out]) => [`${to.toLowerCase()}:${toFunctionSelector(fn)}`, out]),
)
function feeRead(call: { to?: string; data?: string } | undefined): string | undefined {
	return call?.to && call.data ? FEE_READS[`${call.to.toLowerCase()}:${call.data.slice(0, 10)}`] : undefined
}
const BRIDGE = {
	factory: addr(18),
	portal: addr(19),
	hub: word(20),
	token: word(21),
	registry: word(22),
	deployBlock: "2",
	decimals: 6,
	nameWord: word(25),
	symbolWord: word(26),
	factoryTx: word(23),
}

/**
 * The own target on the fake L1, with every section a key-reading CLI requires and addresses no sentinel
 * key owns; `mockAsp` adds the any-depositor bounds.
 */
function deploymentFile(home: string, sections: { pool: boolean; mockAsp?: boolean }, expected: Record<string, unknown> = {}): string {
	const d = {
		...configuredTarget(OWN),
		...(sections.mockAsp && { mockAsp: { maxValue: "1000", valueCap: "100000", labelCap: 2000, postWindowSec: 120 } }),
		network: { ...OWN.network, l1Rpc: rpc, l1SendRpc: rpc },
		expected: {
			guardian: addr(1),
			l1Deployer: addr(2),
			l2Deployer: word(3),
			botPoster: word(4),
			aspPostman: addr(5),
			poolDeployer: addr(6),
			canaryOwner: addr(7),
			canarySender: addr(8),
			demoOwner: addr(24),
			demoSender: addr(25),
			tokenClassId: word(10),
			amounts: { debit: "100", note: "100", bridge: "50" },
			...expected,
		},
		...(sections.pool && {
			pool: {
				poolVault: addr(11),
				entrypoint: addr(12),
				aspRegistry: addr(13),
				keystore: addr(14),
				asset: addr(15),
				deployBlock: "1",
				aspApiUrl: loopback(OWN.network.aspPort),
				accessRouter: addr(16),
				relay: addr(17),
			},
			bridge: BRIDGE,
		}),
	}
	const path = join(home, sections.mockAsp ? "bounded.json" : sections.pool ? "full.json" : "bare.json")
	writeFileSync(path, JSON.stringify(d))
	return path
}

/** `file` rewritten by `change` beside it as `name`. */
function rewritten(file: string, name: string, change: (d: Record<string, unknown>) => void): string {
	const d = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
	change(d)
	const path = join(dirname(file), name)
	writeFileSync(path, JSON.stringify(d))
	return path
}

/**
 * pool1 over the fake L1, its ASP a loopback stand-in nothing serves: on a Sepolia fork, or with `stack`
 * as chain 31337 under `--rehearse`, the only mode but a live run in which its L2 commands run.
 */
/**
 * POOL1 on the stub chain. `deployable` drops the template's cap and adds an ASP key and window, so `deploy` gets past
 * its file checks to the chain.
 */
function pool1File(home: string, o: { stack?: boolean; bridge?: boolean; deployable?: boolean } = {}): { file: string; mode: string[] } {
	const network = { ...POOL1.network, l1Rpc: rpc, l1SendRpc: rpc, ...(o.stack && { l1ChainId: 31337, aztecNode: rpc }) }
	const pool = { ...POOL1.pool, aspApiUrl: loopback(9) }
	const file = join(home, `pool1-${o.stack ? "stack" : "fork"}${o.bridge ? "-bridge" : ""}${o.deployable ? "-deployable" : ""}.json`)
	const { bridge: _committed, ...target } = POOL1
	const { lifetimeCap: _cap, ...uncapped } = target.expected
	// A deployable file names the token class `deploy` creates, so the guard under test is the one that refuses.
	const deployable = {
		...uncapped,
		aspSigner: `0x${"a5".repeat(20)}`,
		aspWindowSec: 900,
		tokenClassId: committedClassIds().labelledToken,
	}
	const expected = o.deployable ? deployable : target.expected
	writeFileSync(file, JSON.stringify({ ...target, expected, network, pool, ...(o.bridge && { bridge: BRIDGE }) }))
	if (!o.stack) return { file, mode: ["--rehearse-fork", rpc] }
	const manifest = join(home, "stack.json")
	writeFileSync(manifest, JSON.stringify({ version: 1, chainId: 31337, l1Rpc: rpc, aztecNode: rpc, pool }))
	return { file, mode: ["--rehearse", manifest] }
}

const sentinels = () => KEY_NAMES.map((k) => [k.name, k.kind === "l1" ? generatePrivateKey() : Fr.random().toString()] as const)

describe("keys", () => {
	it("creates the file 0700/0600, prints addresses only, never rewrites a name, and refuses a looser directory", async () => {
		const home = scratchHome()
		const first = await cli("keys", [], home)
		expect(first.code).toBe(0)
		const path = keyFilePath(home)
		expect([statSync(dirname(path)).mode & 0o777, statSync(path).mode & 0o777]).toEqual([0o700, 0o600])
		const lines = readFileSync(path, "utf8").trim().split("\n")
		const values = lines.map((l) => l.slice(l.indexOf("=") + 1))
		expect(lines.map((l) => l.slice(0, l.indexOf("=")))).toEqual(KEY_NAMES.map((k) => k.name))
		expect(KEY_NAMES.filter((k, i) => !isKeyValue(k.kind, values[i] as string)).map((k) => k.name)).toEqual([])
		expect(leaks(first.out, values)).toEqual([])
		const events = first.out
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l))
		expect(events.map((e) => [e.name, e.created])).toEqual(KEY_NAMES.map((k) => [k.name, true]))

		// A file from before the demo accounts gains them at its end, every earlier line untouched.
		const older = lines.filter((l) => !l.startsWith("DEMO_"))
		writeFileSync(path, `${older.join("\n")}\n`)
		const second = await cli("keys", [], home)
		expect(second.code).toBe(0)
		const after = readFileSync(path, "utf8").trim().split("\n")
		expect(after.slice(0, -2)).toEqual(older)
		expect(after.slice(-2).map((l) => l.slice(0, l.indexOf("=")))).toEqual(["DEMO_OWNER_KEY", "DEMO_SENDER_KEY"])
		expect(
			leaks(
				second.out,
				after.map((l) => l.slice(l.indexOf("=") + 1)),
			),
		).toEqual([])
		expect(second.out.split("\n").filter((l) => l.includes('"created":true'))).toHaveLength(2)

		// A name this tree no longer holds stays where it is, unread, and its value is never printed.
		const leftover = `BOT_INTAKE_SECRET=0x${"5eed".repeat(16)}`
		writeFileSync(path, `${after.join("\n")}\n${leftover}\n`)
		const third = await cli("keys", [], home)
		expect(third.code).toBe(0)
		expect(readFileSync(path, "utf8")).toBe(`${after.join("\n")}\n${leftover}\n`)
		expect(leaks(third.out, ["5eed".repeat(16)])).toEqual([])
		expect(third.out).not.toContain("BOT_INTAKE_SECRET")

		chmodSync(dirname(path), 0o750)
		const loose = await cli("keys", [], home)
		expect([loose.code, loose.out]).toEqual([2, expect.stringMatching(/mode 750/)])
	}, 60_000)

	it("gen-list-key writes one generation's list key once and prints only its address", async () => {
		const home = scratchHome()
		const first = await cli("gen-list-key", ["own-g8"], home)
		expect(first.code).toBe(0)
		const path = listKeyPath("own-g8", home)
		const key = readFileSync(path, "utf8").trim().split("=")[1] as Hex
		expect(JSON.parse(first.out)).toEqual({ event: "list-key", generation: "own-g8", path, address: privateKeyToAddress(key) })
		expect(leaks(first.out, [key])).toEqual([])
		const again = await cli("gen-list-key", ["own-g8"], home)
		expect([again.code, again.out]).toEqual([2, expect.stringMatching(/exists; a list key is written once/)])
		expect(readFileSync(path, "utf8").trim()).toBe(`ASP_SIGNER_KEY=${key}`)
		expect((await cli("gen-list-key", [path], home)).code).toBe(2)
	}, 60_000)

	it("refuses to run while SEED makes Aztec's randomness predictable, creating nothing", async () => {
		const home = scratchHome()
		const seeded = await cli("keys", [], home, { SEED: "seed-value-31337" })
		expect([seeded.code, /refused: env: SEED is set/.test(seeded.out), seeded.out.includes("31337")]).toEqual([2, true, false])
		expect(existsSync(dirname(keyFilePath(home)))).toBe(false)
	}, 60_000)

	it("the pins script refuses to run while SEED is set", async () => {
		const pins = fileURLToPath(new URL("../scripts/pins.ts", import.meta.url))
		const seeded = await script(pins, ["--check"], scratchHome(), { SEED: "seed-value-31337" })
		expect([seeded.code, /env: SEED is set/.test(seeded.out), seeded.out.includes("31337")]).toEqual([1, true, false])
	}, 60_000)
})

describe("every key-reading CLI on a fork", () => {
	const RUNS = (bare: string, full: string, bounded: string): [string, string[]][] => [
		["fund", [full]],
		...(PINNED_FORGE ? [["deploy-pool", [bare]] as [string, string[]]] : []),
		["asp", [full, "--owner", addr(7)]],
		["asp", [full, "--owner", addr(7), "--owner", addr(24)]],
		["asp", [bounded, "--any-depositor"]],
		["asp", [bounded, "--any-depositor", "--owner", addr(24), "--dry-run", "--previous", "http://127.0.0.1:9"]],
		["seed", [full]],
		["seed", [full, "--demo"]],
		["pause", [full, "--factory", addr(18)]],
		["addresses", [full]],
		["fund-sponsor", [bare, "--to", "sponsor", "--deposit-only", "--fee-asset-handler", FEE_HANDLER]],
	]

	const runAll = (home: string) =>
		Promise.all(
			RUNS(
				deploymentFile(home, { pool: false }),
				deploymentFile(home, { pool: true }),
				deploymentFile(home, { pool: true, mockAsp: true }),
			).map(
				async ([name, args]) =>
					[name, await cli(name, [...args, "--rehearse-fork", rpc], home, { PP_FORGE: PINNED_FORGE })] as const,
			),
		)

	it("prints no key value when the keys belong to other accounts", async () => {
		const home = scratchHome()
		const keys = sentinels()
		writeKeyFile(
			forkKeys(home),
			keys.map(([n, v]) => `${n}=${v}`),
		)
		const values = keys.map(([, v]) => v)
		const results = await runAll(home)
		for (const [name, r] of results) {
			const refusal =
				name === "addresses" ? r.code === 0 : r.code === 2 && /refused: account: .* \(after the key read\)$/m.test(r.out)
			expect([name, refusal, leaks(r.out, values)]).toEqual([name, true, []])
		}
		// Both file owners, and no owner at all beside --any-depositor, pass the owner check, so the refusal is the postman key's.
		expect(results.filter(([name]) => name === "asp").map(([, r]) => /the postman key is for/.test(r.out))).toEqual([
			true,
			true,
			true,
			true,
		])
	}, 60_000)

	it("prints no value of a malformed key file, refusing each run by the variable's name", async () => {
		const home = scratchHome()
		const garbage = KEY_NAMES.map((k, i) => [k.name, `SENTINEL-${i}-NOT-A-KEY`] as const)
		writeKeyFile(
			forkKeys(home),
			garbage.map(([n, v]) => `${n}=${v}`),
		)
		for (const [name, r] of await runAll(home))
			expect([
				name,
				r.code,
				r.out.includes("SENTINEL"),
				/refused: keys: \S+ in .* is not a valid.* \(after the key read\)$/m.test(r.out),
			]).toEqual([name, 2, false, true])
	}, 60_000)

	it("refuses an L1 that is not the pinned anvil before opening the key file", async () => {
		const home = scratchHome()
		const [bare, full] = [deploymentFile(home, { pool: false }), deploymentFile(home, { pool: true })]
		const ledger = join(home, "spend.tsv")
		initLedger(ledger)
		answers.web3_clientVersion = "Geth/v1.14.0"
		onTestFinished(() => {
			answers.web3_clientVersion = ANVIL_CLIENT_VERSION
		})
		const runs: [string, string[]][] = [
			["fund", [bare]],
			["deploy-pool", [bare]],
			["asp", [full, "--owner", addr(7)]],
			["seed", [full]],
			["verify-deployment", [full, "--pool-only"]],
			["pause", [full, "--factory", addr(18)]],
			["fund-sponsor", [bare, "--to", "sponsor", "--deposit-only", "--fee-asset-handler", FEE_HANDLER]],
			["deploy-tee-registry", [bare, "--ledger", ledger]],
			["tee-register", [full, "--attestation", home, "--ledger", ledger]],
		]
		const results = await Promise.all(
			runs.map(async ([name, args]) => [name, await cli(name, [...args, "--rehearse-fork", rpc], home)]),
		)
		for (const [name, r] of results as [string, Run][])
			expect([name, r.code, /refused: fork: .*Geth/.test(r.out), r.out.includes("(after the key read)")]).toEqual([
				name,
				2,
				true,
				false,
			])
	}, 60_000)

	it("fund holds its plan to --max-top-ups, not the 0.8 ETH default, and refuses a limit above it or typed without the flag", async () => {
		const home = scratchHome()
		// Every recipient empty and the deployer at 100 ETH: each role's whole need is a top-up.
		answers.eth_getBalance = (p: unknown) => ((p as string[])[0]?.toLowerCase() === addr(2) ? "0x56bc75e2d63100000" : "0x0")
		onTestFinished(() => {
			answers.eth_getBalance = "0x56bc75e2d63100000"
		})
		const file = deploymentFile(home, { pool: false })
		const [flagged, over, typed] = await Promise.all(
			[["--quote", "--max-top-ups", "0.05"], ["--quote", "--max-top-ups", "0.81"], ["0.09"]].map((args) =>
				cli("fund", [file, ...args, "--rehearse-fork", rpc], home),
			),
		)
		expect(flagged?.code, flagged?.out).toBe(0)
		expect(JSON.parse(flagged?.out.trim().split("\n").at(-1) ?? "{}"), flagged?.out).toMatchObject({
			event: "funding-quote",
			topUpLimit: "50000000000000000",
			limits: expect.stringMatching(/^exceeded: .* over its 0\.05 ETH limit$/),
		})
		expect([
			over?.code,
			/refused: argv: --max-top-ups must be above 0 and at most 0\.8 ETH, not 0\.81$/m.test(over?.out ?? ""),
		]).toEqual([2, true])
		expect([
			typed?.code,
			/refused: argv: fund takes the deployment file as its only positional argument$/m.test(typed?.out ?? ""),
		]).toEqual([2, true])
	}, 60_000)

	it("fund refuses a plan whose snapshot block misses a top-up that landed after it, before reading a key", async () => {
		const home = scratchHome()
		answers.eth_getTransactionCount = (p: unknown) => ((p as unknown[])[1] === "pending" ? "0x1" : "0x0")
		onTestFinished(() => {
			answers.eth_getTransactionCount = "0x0"
		})
		const r = await cli("fund", [deploymentFile(home, { pool: false }), "--rehearse-fork", rpc], home)
		expect([r.code, /refused: funds: .* at block 16 but 1 pending .*run again/.test(r.out), /keys/.test(r.out)]).toEqual([
			2,
			true,
			false,
		])
	}, 60_000)

	it.skipIf(!PINNED_FORGE)(
		"deploy-pool refuses caps its balance from a fund at the floor does not cover, past its key's checks and before any send",
		async () => {
			const home = scratchHome()
			answers.eth_getBalance = `0x${needOf("poolDeployer", FEE_FLOOR_WEI).toString(16)}`
			onTestFinished(() => {
				answers.eth_getBalance = "0x56bc75e2d63100000"
			})
			const key = generatePrivateKey()
			writeKeyFile(
				forkKeys(home),
				sentinels().map(([n, v]) => `${n}=${n === "POOL_DEPLOYER_KEY" ? key : v}`),
			)
			const file = deploymentFile(home, { pool: false }, { poolDeployer: privateKeyToAccount(key).address })
			seen.length = 0
			// The fake L1's fee history prices every estimate at 0.7 gwei.
			const r = await cli("deploy-pool", [file, "--rehearse-fork", rpc], home, { PP_FORGE: PINNED_FORGE })
			expect([
				r.code,
				/refused: fees: .* under the .* ETH .* fee estimate of 0.7 gwei; .*wait/.test(r.out),
				leaks(r.out, [key]),
			]).toEqual([2, true, []])
			expect(seen).not.toContain("eth_sendRawTransaction")
		},
		60_000,
	)

	it("fund --quote refuses, signing nothing, while the price with its headroom passes the 1 gwei cap", async () => {
		const quiet = answers.eth_feeHistory
		answers.eth_feeHistory = { oldestBlock: "0x1", baseFeePerGas: ["0x1dcd6500", "0x1dcd6500"], gasUsedRatio: [1], reward: [["0x0"]] }
		onTestFinished(() => {
			answers.eth_feeHistory = quiet
		})
		const home = scratchHome()
		const r = await cli("fund", [deploymentFile(home, { pool: false }), "--quote", "--rehearse-fork", rpc], home)
		expect([
			r.code,
			/refused: fees: a send now takes a max fee of 1001000000 wei .*above its cap .*that send was not signed/.test(r.out),
		]).toEqual([2, true])
	})

	it("fund --quote reads no key: it answers with no key file at all", async () => {
		const home = scratchHome()
		const r = await cli("fund", [deploymentFile(home, { pool: false }), "--quote", "--rehearse-fork", rpc], home)
		expect(r.code).toBe(0)
		const events = r.out
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>)
		expect(events.at(-1)).toMatchObject({ event: "funding-quote", deployer: addr(2), short: "0" })
		expect(events.filter((e) => e.event === "funding-need").map((e) => e.roles)).toContain("guardian")
	}, 60_000)

	it("deploy-pool refuses a file with a pool or a bridge, or a debit its mint cannot hold, before reading a key", async () => {
		const home = scratchHome()
		const bare = deploymentFile(home, { pool: false })
		const huge = (maxUint256 / 5n + 1n).toString()
		const runs: [string, RegExp][] = [
			[deploymentFile(home, { pool: true }), /refused: file: the file already has a pool section/],
			[rewritten(bare, "bridged.json", (d) => Object.assign(d, { bridge: BRIDGE })), /refused: file: the file names a bridge/],
			[
				rewritten(bare, "huge.json", (d) =>
					Object.assign(d.expected as object, { amounts: { debit: huge, note: huge, bridge: "50" } }),
				),
				/refused: file: .* past a uint256/,
			],
		]
		for (const [file, refusal] of runs) {
			const r = await cli("deploy-pool", [file, "--rehearse-fork", rpc], home)
			expect([file, r.code, refusal.test(r.out), r.out.includes("(after the key read)")], r.out).toEqual([file, 2, true, false])
		}
	}, 60_000)

	it("fund --quote budgets the pool deployer for a file with no pool, and not for one that kept its bridge", async () => {
		const home = scratchHome()
		const bare = deploymentFile(home, { pool: false })
		const roles = async (file: string) => {
			const r = await cli("fund", [file, "--quote", "--rehearse-fork", rpc], home)
			expect(r.code, r.out).toBe(0)
			return r.out
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { event: string; roles?: string })
				.flatMap((e) => (e.event === "funding-need" ? (e.roles ?? "").split(",") : []))
		}
		expect(await roles(bare)).toContain("poolDeployer")
		expect(await roles(rewritten(bare, "bridged.json", (d) => Object.assign(d, { bridge: BRIDGE })))).not.toContain("poolDeployer")
	}, 60_000)

	it("fund-sponsor --quote reads no key: it answers with no key file at all", async () => {
		const home = scratchHome()
		const args = [deploymentFile(home, { pool: false }), "--to", "sponsor", "--deposit-only", "--fee-asset-handler", FEE_HANDLER]
		seen.length = 0
		const r = await cli("fund-sponsor", [...args, "--quote", "--rehearse-fork", rpc], home)
		expect(r.code, r.out).toBe(0)
		const quote = r.out
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>)
			.find((e) => e.event === "sponsor-quote")
		expect(quote).toMatchObject({ to: OWN.network.fpc.toLowerCase(), mints: 20, amount: "20000", mintsToSend: 20, journal: "fresh" })
		expect(seen.filter((m) => m.startsWith("eth_send"))).toEqual([])
	}, 60_000)
})

describe("seed", () => {
	it("refuses amounts the asset config would not debit before it signs or sends anything, with --recipient and --demo too", async () => {
		const home = scratchHome()
		const [key, demoKey] = [generatePrivateKey(), generatePrivateKey()]
		const own: Record<string, string> = { CANARY_OWNER_KEY: key, DEMO_OWNER_KEY: demoKey }
		writeKeyFile(
			forkKeys(home),
			sentinels().map(([n, v]) => `${n}=${own[n] ?? v}`),
		)
		const derived = { canaryOwner: privateKeyToAccount(key).address, demoOwner: privateKeyToAccount(demoKey).address }
		const file = deploymentFile(home, { pool: true }, derived)
		seen.length = 0
		const runs = await Promise.all(
			[[], ["--recipient", addr(30)], ["--demo"]].map((extra) => cli("seed", [file, ...extra, "--rehearse-fork", rpc], home)),
		)
		for (const r of runs)
			expect([
				r.code,
				/failed: deposit amounts: a note of 100 debits 101 at 150 bps/.test(r.out),
				leaks(r.out, [key, demoKey]),
			]).toEqual([1, true, []])
		expect([seen.includes("eth_call"), seen.filter((m) => m.startsWith("eth_send"))]).toEqual([true, []])
	}, 60_000)
})

describe("seed's balance check", () => {
	it("refuses an owner holding less of the asset than the debit, naming the shortfall, before it signs or sends anything", async () => {
		const home = scratchHome()
		const key = generatePrivateKey()
		writeKeyFile(
			forkKeys(home),
			sentinels().map(([n, v]) => `${n}=${n === "CANARY_OWNER_KEY" ? key : v}`),
		)
		const owner = privateKeyToAccount(key).address
		// 101 is what a note of 100 debits at the fake L1's 150 bps, so the run passes the debit check.
		const file = deploymentFile(home, { pool: true }, { canaryOwner: owner, amounts: { debit: "101", note: "100", bridge: "50" } })
		answers.eth_call = (p: unknown) => ((p as [{ data: string }])[0].data.startsWith(BALANCE_OF) ? word(100) : undefined)
		onTestFinished(() => {
			delete answers.eth_call
		})
		seen.length = 0
		const r = await cli("seed", [file, "--rehearse-fork", rpc], home)
		const refusal = new RegExp(`refused: balance: ${owner} holds 100 of ${addr(15)}, 1 short of the deposit's debit 101`, "i")
		expect([r.code, refusal.test(r.out), leaks(r.out, [key])]).toEqual([2, true, []])
		expect(seen.filter((m) => m.startsWith("eth_send"))).toEqual([])
	}, 60_000)
})

describe("verify-deployment", () => {
	it("refuses a check it would drop, and any argument after the file, before it reads the file", async () => {
		const home = scratchHome()
		const poolOnly = "refused: argv: --pool-only checks the pool alone: drop --opened, --bot and --label"
		const runs: [string[], string][] = [
			[["--pool-only", "--opened"], poolOnly],
			[["--pool-only", "--bot"], poolOnly],
			[["--pool-only", "--bot", "--label", "1", "--min-sequence", "5"], poolOnly],
			[["--", "--opened"], "refused: argv: verify-deployment takes the deployment file alone, then its flags"],
			[["--bot", "--min-sequence", "5"], "refused: argv: --min-sequence bounds the --label check: pass --label too"],
		]
		const got = await Promise.all(
			runs.map(async ([args]) => {
				const r = await cli("verify-deployment", ["no-such-file.json", ...args], home)
				return [args, r.code, r.out.trim()]
			}),
		)
		expect(got).toEqual(runs.map(([args, refusal]) => [args, 2, refusal]))
	}, 30_000)

	it("refuses a file an earlier tree made, naming where to work it from, before any read", async () => {
		const earlier = fileURLToPath(new URL("../deployments/earlier/testnet-own-g8.json", import.meta.url))
		// A rehearsal's loopback-only transport would refuse the file's public endpoints before any read, were it parsed.
		const home = scratchHome()
		const r = await cli("verify-deployment", [earlier, "--rehearse", join(home, "absent-manifest.json")], home)
		expect([r.code, r.out.trim()]).toEqual([2, `refused: file: ${MADE_BY_AN_EARLIER_TREE}`])
	})
})

describe("fund-sponsor", () => {
	it("refuses a count past its bound, a claim on a fork and a handler from argv off a fork, before it reads the file", async () => {
		const home = scratchHome()
		const fork = ["--rehearse-fork", "http://127.0.0.1:9"]
		const runs: [string[], RegExp][] = [
			[["--mints", "101"], /refused: argv: --mints 101 is above 100; add --many to mean it/],
			[["--mints", "1001", "--many"], /refused: argv: --mints 1001 is past the ceiling of 1000/],
			[fork, /refused: argv: a fork has no Aztec node to claim on: add --deposit-only/],
			[
				["--fee-asset-handler", "0x5602c39a6e9c5ace589f64f754927bcda4f4bfc9"],
				/refused: argv: --fee-asset-handler names an address, on a fork only/,
			],
			[["second.json"], /refused: argv: fund-sponsor takes the deployment file as its only positional argument/],
			[["--pay", "anyone"], /refused: argv: --pay is sponsor or sender, not anyone/],
			[
				["--pay", "sender", "--deposit-only"],
				/refused: argv: --pay sender names who pays for the claim, and --deposit-only makes none/,
			],
		]
		const got = await Promise.all(
			runs.map(async ([args, refusal]) => {
				const r = await cli("fund-sponsor", ["no-such-file.json", "--to", "sponsor", ...args], home)
				return [args, r.code, refusal.test(r.out)]
			}),
		)
		expect(got).toEqual(runs.map(([args]) => [args, 2, true]))
	}, 30_000)
})

describe("an operator target", () => {
	// Every address holds other code than the operator block pins, and every getter returns nothing.
	const MOVED = { eth_getCode: "0x6000", eth_getStorageAt: word(0), eth_call: "0x" }
	const refusal =
		/refused: operator: the pool moved since block 12228161, where it was reviewed: code\.vault\.proxyCodeHash, .* differ at block 16/

	it("refuses every signing command and verify-deployment on a pool that moved, with no key file to read", async () => {
		const home = scratchHome()
		Object.assign(answers, MOVED)
		onTestFinished(() => {
			for (const k of [...Object.keys(MOVED), NODE_INFO]) delete answers[k]
			answers.eth_chainId = "0xaa36a7"
		})
		seen.length = 0
		const fork = pool1File(home)
		const onFork = await Promise.all(
			(
				[
					["seed", [fork.file]],
					["verify-deployment", [fork.file, "--pool-only"]],
				] as const
			).map(async ([name, args]) => [name, await cli(name, [...args, ...fork.mode], home)] as const),
		)
		answers.eth_chainId = "0x7a69"
		answers[NODE_INFO] = nodeInfo({ ...POOL1.network, l1ChainId: 31337 })
		const [stack, full] = [pool1File(home, { stack: true, deployable: true }), pool1File(home, { stack: true, bridge: true })]
		const onStack = await Promise.all(
			(
				[
					["deploy", [stack.file]],
					["open", [full.file, "--factory", BRIDGE.factory]],
					["canary", [full.file, "--signer", "127.0.0.1:1", "--min-sequence", "1", "--post", word(24)]],
				] as const
			).map(async ([name, args]) => [name, await cli(name, [...args, ...full.mode], home)] as const),
		)
		for (const [name, r] of [...onFork, ...onStack]) expect([name, r.code, refusal.test(r.out)], r.out).toEqual([name, 2, true])
		expect([existsSync(keyFilePath(home)), seen.filter((m) => m.startsWith("eth_send"))]).toEqual([false, []])
	}, 60_000)

	it("asp and deploy-pool refuse it: they serve only the own pool", async () => {
		const home = scratchHome()
		const { file, mode } = pool1File(home)
		const runs = await Promise.all([
			cli("asp", [file, "--owner", POOL1.expected.canaryOwner, ...mode], home),
			cli("deploy-pool", [file, ...mode], home),
		])
		for (const r of runs)
			expect([
				r.code,
				/refused: operator: target pool1 uses the operator's pool and ASP; this command serves the own pool/.test(r.out),
			]).toEqual([2, true])
	}, 60_000)
})

describe("canary", () => {
	const RUN = ["--min-sequence", "1", "--post", word(24)]
	const beforeKeyRead = (r: Run) => [r.code, r.out.includes("(after the key read)"), seen.filter((m) => m.startsWith("eth_send"))]

	it("refuses --until with too little time left, or not a unix second, before it loads the file", async () => {
		const home = scratchHome()
		seen.length = 0
		const full = pool1File(home, { stack: true, bridge: true })
		const soon = String(Math.floor(Date.now() / 1000) + 60)
		const runs = await Promise.all(
			[soon, "tomorrow"].map((until) =>
				cli("canary", [full.file, "--signer", "127.0.0.1:9", ...RUN, "--until", until, ...full.mode], home),
			),
		)
		expect(runs.map((r) => [r.code, r.out.match(/refused: (until|argv): (\S+ \S+)/)?.slice(1), seen.length])).toEqual([
			[2, ["until", "--until leaves"], 0],
			[2, ["argv", "--until takes"], 0],
		])
	}, 60_000)

	it("refuses a run without --signer before it loads the file", async () => {
		const home = scratchHome()
		seen.length = 0
		const full = pool1File(home, { stack: true, bridge: true })
		const r = await cli("canary", [full.file, ...RUN, ...full.mode], home)
		expect([...beforeKeyRead(r), /^refused: argv: --signer takes 127\.0\.0\.1:<port>/m.test(r.out), seen], r.out).toEqual([
			2,
			false,
			[],
			true,
			[],
		])
	}, 60_000)

	it("refuses a run whose file names one account as both the canary's owner and its sender, before any key read", async () => {
		const home = scratchHome()
		answers.eth_chainId = "0x7a69"
		answers[NODE_INFO] = nodeInfo({ ...POOL1.network, l1ChainId: 31337 })
		onTestFinished(() => {
			delete answers[NODE_INFO]
			answers.eth_chainId = "0xaa36a7"
		})
		seen.length = 0
		const full = pool1File(home, { stack: true, bridge: true })
		const d = JSON.parse(readFileSync(full.file, "utf8"))
		writeFileSync(full.file, JSON.stringify({ ...d, expected: { ...d.expected, canarySender: d.expected.canaryOwner.toLowerCase() } }))
		const r = await cli("canary", [full.file, "--signer", "127.0.0.1:9", ...RUN, ...full.mode], home)
		expect([...beforeKeyRead(r), /^refused: account: the canary sender is the owner$/m.test(r.out)], r.out).toEqual([
			2,
			false,
			[],
			true,
		])
		expect(existsSync(keyFilePath(home))).toBe(false)
	}, 60_000)

	// A run reads the operator's pool first, which the operator target's test holds; --settle reads none.
	it("refuses a --settle against a generation that binds no enclave registry, before any key read", async () => {
		const home = scratchHome()
		answers.eth_chainId = "0x7a69"
		answers[NODE_INFO] = nodeInfo({ ...POOL1.network, l1ChainId: 31337 })
		onTestFinished(() => {
			delete answers[NODE_INFO]
			answers.eth_chainId = "0xaa36a7"
		})
		seen.length = 0
		const full = pool1File(home, { stack: true, bridge: true })
		const signer = ["--signer", "127.0.0.1:9"]
		const r = await cli("canary", [full.file, ...signer, "--settle", word(24), ...full.mode], home)
		expect(
			[...beforeKeyRead(r), /refused: enclave: the stack manifest .* has no generation whose enclave registry to bind/.test(r.out)],
			r.out,
		).toEqual([2, false, [], true])
		expect(existsSync(keyFilePath(home))).toBe(false)
	}, 60_000)
})

describe("the demo accounts", () => {
	it("seed --demo and asp refuse what the file does not commit, printing no key value", async () => {
		const key = generatePrivateKey()
		const keys = sentinels().map(([n, v]) => [n, n === "CANARY_OWNER_KEY" ? key : v] as const)
		const canaryOwner = privateKeyToAccount(key).address
		// One home per case: each writes its own variant of the deployment file.
		const run = (name: string, args: string[], expected: Record<string, string | undefined>) => {
			const home = scratchHome()
			writeKeyFile(
				forkKeys(home),
				keys.map(([n, v]) => `${n}=${v}`),
			)
			return cli(name, [deploymentFile(home, { pool: true }, { canaryOwner, ...expected }), ...args, "--rehearse-fork", rpc], home)
		}
		const cases: [Promise<Run>, RegExp][] = [
			...[
				["--demo", "--recipient", addr(30)],
				["--no-register", "--recipient", addr(30)],
				["--no-register", "--demo"],
			].map((args): [Promise<Run>, RegExp] => [
				run("seed", args, {}),
				/refused: argv: --no-register, --recipient and --demo exclude each other/,
			]),
			[run("seed", ["--demo"], { demoOwner: undefined }), /refused: file: --demo needs expected.demoOwner/],
			[run("seed", ["--demo"], { demoOwner: canaryOwner }), /refused: file: expected.demoOwner is the canary owner/],
			[run("seed", ["--demo"], {}), /refused: account: the demo owner key is for 0x\w+, the file expects/],
			[run("asp", ["--owner", canaryOwner, "--owner", addr(31)], {}), /refused: account: --owner 0x0+1f is neither/],
		]
		for (const [r, refusal] of await Promise.all(cases.map(async ([p, re]) => [await p, re] as const)))
			expect([
				r.code,
				refusal.test(r.out),
				leaks(
					r.out,
					keys.map(([, v]) => v),
				),
			]).toEqual([2, true, []])
	}, 60_000)
})

describe("a keyed command loads fetched code only after the checkout verifies", () => {
	// Under this preload, fetched code cannot load and the checkout always fails verification: a run that
	// prints that refusal verified before loading, with or without a checkout on the host.
	const PRELOAD = fileURLToPath(import.meta.resolve("@pp/pp-env/no-fetched-code"))
	const REFUSED = "the checkout is refused under no-fetched-code"
	const verifiedFirst = (r: Run) => [r.out.includes(REFUSED), /loaded fetched code|Cannot find (module|package)/.test(r.out)]

	it("asp, seed, the pool check deploy shares (through verify-deployment --pool-only) and, beside the pinned forge, deploy-pool, each past every guard", async () => {
		const home = scratchHome()
		const [postman, owner, deployer] = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()]
		const own: Record<string, string> = { ASP_POSTMAN_KEY: postman, CANARY_OWNER_KEY: owner, POOL_DEPLOYER_KEY: deployer }
		writeKeyFile(
			forkKeys(home),
			sentinels().map(([n, v]) => `${n}=${own[n] ?? v}`),
		)
		const expected = {
			aspPostman: privateKeyToAccount(postman).address,
			canaryOwner: privateKeyToAccount(owner).address,
			poolDeployer: privateKeyToAccount(deployer).address,
			// What a note of 100 debits at the fake L1's 150 bps, so seed passes its debit check.
			amounts: { debit: "101", note: "100", bridge: "50" },
		}
		const [bare, full] = [deploymentFile(home, { pool: false }, expected), deploymentFile(home, { pool: true }, expected)]
		answers.eth_call = (p: unknown) => ((p as [{ data: string }])[0].data.startsWith(BALANCE_OF) ? word(1000) : undefined)
		onTestFinished(() => {
			delete answers.eth_call
		})
		const runs: [string, string[]][] = [
			["asp", [full, "--owner", expected.canaryOwner]],
			["seed", [full]],
			// `deploy` runs only live on Sepolia, where its pool check reads the own pool's code; this keyless command runs the same check on a fork.
			["verify-deployment", [full, "--pool-only"]],
			...(PINNED_FORGE ? [["deploy-pool", [bare]] as [string, string[]]] : []),
		]
		const results = await Promise.all(
			runs.map(async ([name, args]) => {
				const r = await cli(name, [...args, "--rehearse-fork", rpc], home, { PP_FORGE: PINNED_FORGE }, PRELOAD)
				return [name, ...verifiedFirst(r), leaks(r.out, [postman, owner, deployer])]
			}),
		)
		expect(results).toEqual(runs.map(([name]) => [name, true, false, []]))
	}, 60_000)

	it("every rehearsal part but the keyless pause", async () => {
		const home = scratchHome()
		const rehearse = fileURLToPath(new URL("../scripts/rehearse.ts", import.meta.url))
		// With no PP_STACK_MANIFEST, an on-stack part would start with-stack, which loads pp-env too.
		const extra = { PP_STACK_MANIFEST: undefined }
		const parts = ["fork", "send-faults", "pool1", "stack", "canary-failures"]
		const results = await Promise.all(
			parts.map(async (part) => [part, ...verifiedFirst(await script(rehearse, [part], home, extra, PRELOAD))]),
		)
		expect(results).toEqual(parts.map((part) => [part, true, false]))
	}, 60_000)
})

describe("asp --any-depositor", () => {
	it("refuses before any key file is read: no mockAsp block, an owner not the file's, and --dry-run without its URL or off loopback", async () => {
		const home = scratchHome()
		const [full, bounded] = [deploymentFile(home, { pool: true }), deploymentFile(home, { pool: true, mockAsp: true })]
		const local = ["--previous", "http://127.0.0.1:9"]
		const cases: [string[], RegExp][] = [
			[[full, "--any-depositor"], /refused: file: --any-depositor needs the file's mockAsp block/],
			[[bounded, "--any-depositor", "--owner", addr(31)], /refused: account: --owner 0x0+1f is neither/],
			[[bounded, "--dry-run", ...local], /refused: argv: --dry-run plans an --any-depositor run/],
			[[bounded, "--any-depositor", "--dry-run"], /refused: argv: --dry-run needs --previous/],
			[[bounded, "--any-depositor", ...local], /refused: argv: --previous is read by --dry-run alone/],
			[
				[bounded, "--any-depositor", "--dry-run", "--previous", "http://10.0.0.1:48602"],
				/refused: argv: --previous must be an http URL on loopback/,
			],
			[
				[bounded, "--any-depositor", "--dry-run", "--previous", "https://127.0.0.1:48602"],
				/refused: argv: --previous must be an http URL on loopback/,
			],
		]
		const runs = await Promise.all(cases.map(([args]) => cli("asp", [...args, "--rehearse-fork", rpc], home)))
		expect(runs.map((r, i) => [r.code, (cases[i] as [string[], RegExp])[1].test(r.out)])).toEqual(cases.map(() => [2, true]))
		expect(existsSync(keyFilePath(home))).toBe(false)
	}, 60_000)
})

describe("the keyed commands check the binary they run and the key file they refuse", () => {
	it("a fork run refuses the key file a live run reads, whatever $HOME is, and a linked one, and reads a scratch one", async () => {
		const home = scratchHome()
		const scratch = scratchHome()
		const keys = { [home]: sentinels(), [scratch]: sentinels() }
		for (const h of [home, scratch])
			writeKeyFile(
				h,
				(keys[h] ?? []).map(([n, v]) => `${n}=${v}`),
			)
		const linked = scratchHome()
		mkdirSync(dirname(keyFilePath(linked)), { recursive: true, mode: 0o700 })
		symlinkSync(keyFilePath(scratch), keyFilePath(linked))
		const file = deploymentFile(home, { pool: true })
		const run = (scratchHome: string | undefined) =>
			cli("addresses", [file, "--rehearse-fork", rpc], home, { PP_TESTNET_SCRATCH_HOME: scratchHome })
		const runs = await Promise.all([undefined, "", home, linked, scratch].map(run))
		expect(
			runs.map((r) => r.out.match(/refused: keys: .*(under PP_TESTNET_SCRATCH_HOME|never \$HOME|is a link)/)?.[1] ?? r.code),
		).toEqual(["under PP_TESTNET_SCRATCH_HOME", "under PP_TESTNET_SCRATCH_HOME", "never $HOME", "is a link", 0])
		// The run that passed read the scratch file's keys, not $HOME's.
		const deployerOf = (h: string) => privateKeyToAccount(new Map(keys[h]).get("L1_DEPLOYER_KEY") as `0x${string}`).address
		expect([runs[4]?.out.includes(deployerOf(scratch)), runs[4]?.out.includes(deployerOf(home))]).toEqual([true, false])
	}, 60_000)

	it("a fork run sends only where argv names: --rehearse-fork-send names an endpoint in front of the fork", async () => {
		const home = scratchHome()
		writeKeyFile(
			forkKeys(home),
			sentinels().map(([n, v]) => `${n}=${v}`),
		)
		const front = rpc.replace("127.0.0.1", "localhost")
		const path = deploymentFile(home, { pool: true })
		const d = JSON.parse(readFileSync(path, "utf8"))
		writeFileSync(path, JSON.stringify({ ...d, network: { ...d.network, l1SendRpc: front } }))
		const run = (args: string[]) => cli("addresses", [path, ...args], home)
		const runs = await Promise.all([
			run(["--rehearse-fork", rpc]),
			run(["--rehearse-fork", rpc, "--rehearse-fork-send", front]),
			run(["--rehearse-fork-send", front]),
		])
		expect(runs.map((r) => r.out.match(/refused: (\w+): /)?.[1] ?? r.code)).toEqual(["transport", 0, "argv"])
	}, 60_000)

	it("deploy-pool refuses a forge other than the pinned build, at PP_FORGE or the tools cache, before reading a key", async () => {
		const keys = scratchHome()
		const key = generatePrivateKey()
		writeKeyFile(
			keys,
			sentinels().map(([n, v]) => `${n}=${n === "POOL_DEPLOYER_KEY" ? key : v}`),
		)
		const log = join(keys, "forge.log")
		const fake = `#!/bin/sh\necho "$1 key=\${PRIVATE_KEY:+set}" >> '${log}'\n`
		const [viaEnv, viaCache] = [scratchHome(), scratchHome()]
		writeFileSync(join(viaEnv, "forge"), fake, { mode: 0o755 })
		const cached = join(viaCache, ".cache/pp/tools/foundry-1.7.1/forge")
		mkdirSync(dirname(cached), { recursive: true })
		writeFileSync(cached, fake, { mode: 0o755 })
		const deployer = { poolDeployer: privateKeyToAccount(key).address }
		const runs = await Promise.all([
			cli("deploy-pool", [deploymentFile(viaEnv, { pool: false }, deployer), "--rehearse-fork", rpc], viaEnv, {
				PP_TESTNET_SCRATCH_HOME: keys,
				PP_FORGE: join(viaEnv, "forge"),
			}),
			// No key file at all: the forge refusal comes first.
			cli("deploy-pool", [deploymentFile(viaCache, { pool: false }, deployer), "--rehearse-fork", rpc], viaCache, {
				PP_TESTNET_SCRATCH_HOME: undefined,
			}),
		])
		for (const r of runs) expect([r.code, /refused: forge: /.test(r.out), leaks(r.out, [key])], r.out).toEqual([2, true, []])
		expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("key=set")
	}, 60_000)

	it("open holds a bridge's pin to its standalone registry before it reads the guardian's key", async () => {
		const home = scratchHome()
		const guardianKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
		const recipient = word(44)
		const path = deploymentFile(home, { pool: true }, { guardian: privateKeyToAccount(guardianKey).address, teeL2Recipient: recipient })
		const d = JSON.parse(readFileSync(path, "utf8"))
		const tee = { registry: addr(40), certManager: addr(41), nitroValidator: addr(42), deployBlock: "1" }
		const pin = { teeRegistry: tee.registry, pcr0Hash: word(43), teeL2Recipient: recipient }
		writeFileSync(
			path,
			JSON.stringify({ ...d, network: { ...d.network, l1ChainId: 31337, aztecNode: rpc }, tee, bridge: { ...d.bridge, ...pin } }),
		)
		const manifest = join(home, "own-stack.json")
		const { accessRouter: _a, relay: _r, ...pool } = d.pool
		writeFileSync(manifest, JSON.stringify({ version: 1, chainId: 31337, l1Rpc: rpc, aztecNode: rpc, pool }))
		Object.assign(answers, { eth_chainId: "0x7a69", [NODE_INFO]: nodeInfo({ ...OWN.network, l1ChainId: 31337 }), eth_getCode: "0x" })
		onTestFinished(() => {
			for (const k of [NODE_INFO, "eth_getCode"]) delete answers[k]
			answers.eth_chainId = "0xaa36a7"
		})
		seen.length = 0
		const r = await cli("open", [path, "--factory", BRIDGE.factory, "--rehearse", manifest], home, {
			PP_REHEARSE_GUARDIAN_KEY: guardianKey,
		})
		expect([r.code, /refused: pins: .*TeeRegistry/.test(r.out), r.out.includes("(after the key read)")], r.out).toEqual([
			2,
			true,
			false,
		])
		expect(seen.filter((m) => m.startsWith("eth_send"))).toEqual([])
	}, 60_000)

	it("open refuses a guardian short of a replacement pause after this open's own cost, or with an unmined send", async () => {
		const home = scratchHome()
		// Anvil's first well-known key: the only kind a local-stack rehearsal reads.
		const guardianKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
		const path = deploymentFile(home, { pool: true }, { guardian: privateKeyToAccount(guardianKey).address })
		const d = JSON.parse(readFileSync(path, "utf8"))
		d.network = { ...d.network, l1ChainId: 31337, aztecNode: rpc }
		writeFileSync(path, JSON.stringify(d))
		const manifest = join(home, "own-stack.json")
		const { accessRouter: _a, relay: _r, ...pool } = d.pool
		writeFileSync(manifest, JSON.stringify({ version: 1, chainId: 31337, l1Rpc: rpc, aztecNode: rpc, pool }))
		Object.assign(answers, {
			eth_chainId: "0x7a69",
			[NODE_INFO]: nodeInfo({ ...OWN.network, l1ChainId: 31337 }),
			eth_getBalance: `0x${pauseHeadroomShort(0n).toString(16)}`,
		})
		onTestFinished(() => {
			delete answers[NODE_INFO]
			Object.assign(answers, { eth_chainId: "0xaa36a7", eth_getBalance: "0x56bc75e2d63100000" })
		})
		seen.length = 0
		const open = () =>
			cli("open", [path, "--factory", BRIDGE.factory, "--rehearse", manifest], home, { PP_REHEARSE_GUARDIAN_KEY: guardianKey })
		const short = await open()
		expect(
			[short.code, /refused: gas: .*short of a replacement pause .* after this open's most of/.test(short.out)],
			short.out,
		).toEqual([2, true])
		// The latest block is 16 and the finalized one 12, with a hash of its own.
		const head = answers.eth_getBlockByNumber as object
		Object.assign(answers, {
			eth_getBalance: "0x56bc75e2d63100000",
			eth_getTransactionCount: (p: unknown) => ((p as unknown[])[1] === "pending" ? "0x1" : "0x0"),
			eth_getBlockByNumber: (p: unknown) =>
				(p as unknown[])[0] === "finalized" ? { ...head, number: "0xc", hash: `0x${"c".repeat(64)}` } : { ...head, number: "0x10" },
		})
		onTestFinished(() => {
			Object.assign(answers, { eth_getTransactionCount: "0x0", eth_getBlockByNumber: head })
		})
		// A send endpoint of its own is asked for the pending count too.
		writeFileSync(path, JSON.stringify({ ...d, network: { ...d.network, l1SendRpc: rpc.replace("127.0.0.1", "localhost") } }))
		seen.length = 0
		counts.length = 0
		const pending = await open()
		expect(
			[pending.code, /refused: gas: the guardian has 1 unmined transactions from nonce 0 at block 16/.test(pending.out)],
			pending.out,
		).toEqual([2, true])
		// The read endpoint at the checked block and at the finalized one's hash, and each endpoint pending.
		expect(counts.sort()).toEqual(["127.0.0.1 0x10", "127.0.0.1 hash", "127.0.0.1 pending", "localhost pending"])
		// Mined and pending at nonce 1, one transaction not final yet at the finalized block's hash.
		answers.eth_getTransactionCount = (p: unknown) => (typeof (p as unknown[])[1] === "object" ? "0x0" : "0x1")
		const notFinal = await open()
		expect(
			[
				notFinal.code,
				/refused: gas: the guardian's transactions from nonce 0 are not final at block 12; run open again/.test(notFinal.out),
			],
			notFinal.out,
		).toEqual([2, true])
		expect(seen.filter((m) => m.startsWith("eth_send"))).toEqual([])
	}, 60_000)

	it("pause refuses, signing nothing, when a block lands while it prepares and the next base fee passes its max fee", async () => {
		const home = scratchHome()
		const guardianKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
		const path = deploymentFile(home, { pool: true }, { guardian: privateKeyToAccount(guardianKey).address })
		const d = JSON.parse(readFileSync(path, "utf8"))
		d.network = { ...d.network, l1ChainId: 31337, aztecNode: rpc }
		writeFileSync(path, JSON.stringify(d))
		const manifest = join(home, "own-stack.json")
		const { accessRouter: _a, relay: _r, ...pool } = d.pool
		writeFileSync(manifest, JSON.stringify({ version: 1, chainId: 31337, l1Rpc: rpc, aztecNode: rpc, pool }))
		const ENTRIES_PAUSED = toFunctionSelector("entriesPaused()")
		const estimates: Record<string, unknown>[] = []
		let landed = false
		const quiet = answers.eth_feeHistory
		Object.assign(answers, {
			eth_chainId: "0x7a69",
			[NODE_INFO]: nodeInfo({ ...OWN.network, l1ChainId: 31337 }),
			eth_call: (p: unknown) => ((p as [{ data: string }])[0].data.startsWith(ENTRIES_PAUSED) ? word(0) : undefined),
			// The block lands while the pause is prepared: its estimate priced at 0.7 gwei, the next base fee is then 20 gwei.
			eth_estimateGas: (p: unknown) => {
				estimates.push((p as [Record<string, unknown>])[0])
				landed = true
				return "0x7148"
			},
			eth_feeHistory: () =>
				landed
					? { oldestBlock: "0x1", baseFeePerGas: ["0x5f5e100", "0x4a817c800"], gasUsedRatio: [1], reward: [["0x1dcd6500"]] }
					: quiet,
		})
		onTestFinished(() => {
			for (const k of [NODE_INFO, "eth_call"]) delete answers[k]
			Object.assign(answers, { eth_chainId: "0xaa36a7", eth_estimateGas: "0x5208", eth_feeHistory: quiet })
		})
		seen.length = 0
		const r = await cli("pause", [path, "--factory", BRIDGE.factory, "--rehearse", manifest], home, {
			PP_REHEARSE_GUARDIAN_KEY: guardianKey,
		})
		expect(
			[
				r.code,
				/refused: fees: the next base fee is 20 gwei, above the 1\.4 gwei max fee this pause at nonce 0 would sign at/.test(r.out),
			],
			r.out,
		).toEqual([2, true])
		// Estimated with fee fields, the gas would be held to the latest base fee and the balance before the check ran.
		expect(estimates.map((q) => [q.maxFeePerGas, q.maxPriorityFeePerGas, q.gasPrice])).toEqual([[undefined, undefined, undefined]])
		expect([r.out.includes('"event":"pause-limits"'), r.out.includes('"event":"pause-signed"')]).toEqual([true, false])
		expect(seen.filter((m) => m.startsWith("eth_send"))).toEqual([])

		// A quiet head and a guardian short of the gas: the limit is the funded 135,000, not the 29,000 estimated.
		Object.assign(answers, { eth_feeHistory: quiet, eth_getBalance: "0x5af3107a4000" })
		onTestFinished(() => {
			answers.eth_getBalance = "0x56bc75e2d63100000"
		})
		const poor = await cli("pause", [path, "--factory", BRIDGE.factory, "--rehearse", manifest], home, {
			PP_REHEARSE_GUARDIAN_KEY: guardianKey,
		})
		expect(
			[
				poor.code,
				/refused: fees: this pause at nonce 0 can cost 0\.000189 ETH \(135000 gas at 1\.4 gwei\), more than the guardian's 0\.0001 ETH/.test(
					poor.out,
				),
			],
			poor.out,
		).toEqual([2, true])
		expect(seen.filter((m) => m.startsWith("eth_send"))).toEqual([])
	}, 60_000)
})
