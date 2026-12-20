import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "../..")

/** `script`, run as an ES module by the `node` on PATH in `cwd`: its exit code, stdout and stderr. */
async function node(script: string, cwd: string) {
	const child = Bun.spawn(["node", "--input-type=module", "-e", script], { cwd, stdout: "pipe", stderr: "pipe" })
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	return { code, stdout, stderr }
}

// Dependents load every entry under native Node too, which resolves only specifiers that name a
// real file or a package.json mapping: no tsconfig paths, and no emitted `.js` beside a `.ts`.
// The import goes through a linked dependent, as a workspace's would, not through self-reference.
// A `require()` of an entry (Node 22.12+) fails on any top-level await in its graph.
test("native Node loads every entry with the exports Bun sees, by import and by require", async () => {
	const strips = (await Bun.$`node -p process.features.typescript`.text()).trim()
	expect(["strip", "transform"], "node on PATH must run TypeScript (Node 22.18+ or 23.6+)").toContain(strips)
	const parent = join(homedir(), ".cache/pp/pp-env")
	mkdirSync(parent, { recursive: true })
	const dependent = mkdtempSync(join(parent, "node-dependent-"))
	try {
		mkdirSync(join(dependent, "node_modules/@pp"), { recursive: true })
		symlinkSync(ROOT, join(dependent, "node_modules/@pp/pp-env"))
		for (const entry of ["@pp/pp-env", "@pp/pp-env/client", "@pp/pp-env/fork"]) {
			const expected = Object.keys(await import(entry)).sort()
			const { code, stdout, stderr } = await node(
				`import { createRequire } from "node:module"
				const entry = ${JSON.stringify(entry)}
				let required
				try { required = createRequire(process.cwd() + "/")(entry) } catch (e) { required = e.code ?? String(e) }
				const imported = await import(entry)
				console.log(JSON.stringify({ keys: Object.keys(imported).sort(), required: required === imported || required }))`,
				dependent,
			)
			expect(code, `${entry}: ${stderr}`).toBe(0)
			const { keys, required } = JSON.parse(stdout)
			expect(keys, entry).toEqual(expected)
			expect(required, `${entry}: require() returns the module import() loads`).toBe(true)
		}
	} finally {
		rmSync(dependent, { recursive: true, force: true })
	}
}, 60_000)

// Each copy of viem is its own module instance under Node as under Bun, and Node resolves the SDK's build on
// its own: the SDK's error checks must hold for this client there too.
test("under native Node, the SDK splits on a -32602 from the client pp-env builds it", async () => {
	const { code, stdout, stderr } = await node(
		`import { createServer } from "node:http"
		import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
		import { createWalletClient, http } from "viem"
		const { contracts } = await import(new URL("src/client/pool.ts", "file://" + process.cwd() + "/").href)
		const { MerkleService, PoseidonHashService, ViemRPCInteractor } = await import("#ppv2/evm-sdk")
		const server = createServer((req, res) => {
			let body = ""
			req.on("data", (c) => (body += c))
			req.on("end", () => {
				const { id, method } = JSON.parse(body)
				const answer = method === "eth_chainId" ? { result: "0x7a69" } : { error: { code: -32602, message: "invalid params" } }
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }))
			})
		})
		await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
		const rpcUrl = "http://127.0.0.1:" + server.address().port
		const a = "0x" + "11".repeat(20)
		const config = { rpcUrl, chainId: 31337, aspUrl: rpcUrl, circuitsDir: "", deployment: { pool: a, entrypoint: a, keystore: a, aspRegistry: a, deployBlock: 1n } }
		const wallet = createWalletClient({ transport: http(rpcUrl), account: privateKeyToAccount(generatePrivateKey()) })
		const merkle = new MerkleService({ hashService: await PoseidonHashService.create() })
		const event = { type: "event", name: "Deposited", inputs: [{ type: "uint256", name: "value" }] }
		const err = await contracts(config, wallet, merkle)
			.rpcInteractor.getLogs({ address: a, events: [event], fromBlock: 1n, toBlock: 999n })
			.then(() => undefined, (e) => e)
		server.close()
		console.log(JSON.stringify({ failed: err !== undefined, splits: ViemRPCInteractor.isProviderLimitError(err) }))`,
		ROOT,
	)
	expect(code, stderr).toBe(0)
	expect(JSON.parse(stdout)).toEqual({ failed: true, splits: true })
}, 60_000)
