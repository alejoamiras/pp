// deploy checks the forge build before the enclave registry, so this file runs only beside the committed build: CI's
// forge job runs it whole, after the creation-code test has held the build to its pins.
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { toFunctionSelector } from "viem"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildMismatch } from "./creation"
import { loopback } from "./network"
import { NODE_INFO, nodeInfo } from "./rehearse/node-stub"
import { scratchHome } from "./test-support"

const OWN = JSON.parse(readFileSync(fileURLToPath(new URL("../deployments/testnet-own.json", import.meta.url)), "utf8"))
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
const asWord = (a: string) => `0x${a.slice(2).padStart(64, "0")}`
const [FACTORY, IMPLEMENTATION, REGISTRY] = [addr(18), addr(50), addr(51)]

/** The calls the stack generation answers: its implementation, and that implementation's enclave registry. */
const READS: Record<string, string> = {
	[`${FACTORY}:${toFunctionSelector("IMPLEMENTATION()")}`]: asWord(IMPLEMENTATION),
	[`${IMPLEMENTATION}:${toFunctionSelector("TEE_REGISTRY()")}`]: asWord(REGISTRY),
}

// A loopback chain 31337 whose registry logged no key; anything it is not told errors. `seen` records every method.
let server: Server
let rpc: string
const seen: string[] = []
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
	const result = answers[method]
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

/** `deploy` with `home` as `$HOME`, stdin closed, and no rehearsal key in its environment. */
function deploy(args: string[], home: string): Promise<{ code: number | null; out: string }> {
	const cli = fileURLToPath(new URL("./cli/deploy.ts", import.meta.url))
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [cli, ...args], {
			env: { PATH: process.env.PATH, HOME: home, PP_TESTNET_SCRATCH_HOME: join(home, "fork-keys") },
			stdio: ["ignore", "pipe", "pipe"],
		})
		let out = ""
		child.stdout.on("data", (b) => (out += b))
		child.stderr.on("data", (b) => (out += b))
		child.on("error", reject)
		child.on("close", (code) => resolve({ code, out }))
	})
}

describe("deploy's enclave registry", () => {
	it.skipIf(buildMismatch() !== undefined)(
		"refuses a rehearsal whose stack generation binds a registry holding no key, before reading one",
		async () => {
			const home = scratchHome()
			const pool = { poolVault: addr(11), entrypoint: addr(12), aspRegistry: addr(13), keystore: addr(14), asset: addr(15) }
			const network = { ...OWN.network, l1ChainId: 31337, l1Rpc: rpc, l1SendRpc: undefined, aztecNode: rpc }
			const { bridge: _committed, ...target } = OWN
			const { lifetimeCap: _cap, ...expected } = OWN.expected
			const file = join(home, "stack-deploy.json")
			writeFileSync(file, JSON.stringify({ ...target, network, expected, pool: { ...OWN.pool, ...pool } }))
			const bridge = {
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
			const stackPool = { ...pool, deployBlock: "1", aspApiUrl: loopback(OWN.network.aspPort) }
			const manifest = join(home, "stack.json")
			writeFileSync(manifest, JSON.stringify({ version: 1, chainId: 31337, l1Rpc: rpc, aztecNode: rpc, pool: stackPool, bridge }))
			seen.length = 0
			const r = await deploy([file, "--rehearse", manifest], home)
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
