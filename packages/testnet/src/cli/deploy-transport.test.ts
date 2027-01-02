import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"
import { createWalletClient, type Hex, http } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { parseDeployment } from "../schema"
import { deployTransport, l1Chain } from "./wallet"

const OWN = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/testnet-own.template.json", import.meta.url)), "utf8"))
// anvil's first well-known key: never a funded key anywhere this test reaches.
const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")

// A loopback Sepolia endpoint that records every method and answers only the chain id.
let server: Server
let url: string
const seen: string[] = []
beforeAll(async () => {
	server = createServer((req, res) => {
		let body = ""
		req.on("data", (b) => (body += b))
		req.on("end", () => {
			const { id, method } = JSON.parse(body) as { id: number; method: string }
			seen.push(method)
			res.setHeader("content-type", "application/json")
			res.end(
				JSON.stringify(
					method === "eth_chainId"
						? { jsonrpc: "2.0", id, result: "0xaa36a7" }
						: { jsonrpc: "2.0", id, error: { code: -32000, message: "stub" } },
				),
			)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

describe("deploy's L1 wallet transport", () => {
	it("sends nothing when a signed send's worst case passes the run's cap", async () => {
		const d = parseDeployment({
			...OWN,
			network: { ...OWN.network, l1Rpc: url, l1SendRpc: url },
			expected: { ...OWN.expected, l1Deployer: account.address },
		})
		const transport = deployTransport(d)(http(url))
		const wallet = createWalletClient({ account, chain: l1Chain(d), transport })
		// 61 M gas at the 1 gwei cap: 0.061 ETH of worst case, past 60 M gas at 1 gwei.
		const raw = await account.signTransaction({
			chainId: 11155111,
			nonce: 0,
			to: account.address,
			value: 0n,
			gas: 61_000_000n,
			maxFeePerGas: 1_000_000_000n,
			maxPriorityFeePerGas: 1n,
			type: "eip1559",
		})
		await expect(wallet.sendRawTransaction({ serializedTransaction: raw as Hex })).rejects.toThrow(/past its \d+ wei cap/)
		expect(seen).not.toContain("eth_sendRawTransaction")
	}, 60_000)
})

/** Runs `body` under the CLIs' `main` in a child, as a command runs, and returns its exit code and stderr. */
function underMain(body: string): { status: number | null; stderr: string } {
	const code = `const { main } = await import("./src/cli/common.ts"); await main(async () => { ${body} })`
	const r = spawnSync(process.execPath, ["-e", code], {
		cwd: fileURLToPath(new URL("../..", import.meta.url)),
		env: { PATH: process.env.PATH ?? "", STUB_URL: url },
		encoding: "utf8",
		timeout: 60_000,
	})
	return { status: r.status, stderr: r.stderr }
}

describe("a command's exit on a refusal its callee wrapped", () => {
	it("exits 2 for fees when a contract deployment's signed worst case passes the cap", () => {
		const before = seen.length
		const r = underMain(`
			const { readFileSync } = await import("node:fs")
			const { createWalletClient, http } = await import("viem")
			const { privateKeyToAccount } = await import("viem/accounts")
			const { parseDeployment } = await import("./src/schema.ts")
			const { deployTransport, l1Chain } = await import("./src/cli/wallet.ts")
			const own = JSON.parse(readFileSync("fixtures/testnet-own.template.json", "utf8"))
			const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
			const url = process.env.STUB_URL
			const d = parseDeployment({ ...own, network: { ...own.network, l1Rpc: url, l1SendRpc: url }, expected: { ...own.expected, l1Deployer: account.address } })
			const wallet = createWalletClient({ account, chain: l1Chain(d), transport: deployTransport(d)(http(url)) })
			await wallet.deployContract({ abi: [], bytecode: "0x00", nonce: 0, gas: 61_000_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n })
		`)
		expect(r.stderr).toMatch(/refused: fees: .*past its \d+ wei cap/)
		expect(r.status).toBe(2)
		expect(seen.slice(before)).not.toContain("eth_sendRawTransaction")
	}, 60_000)

	// `main`'s mapping alone: that deploy refuses a node that moved is cli-deploy.test.ts's case.
	it("exits 2 for node when the cause it wraps is a NodeMovedError", () => {
		const r = underMain(`
			const { NodeMovedError } = await import("@pp/bridge-core/generation-bindings")
			throw new Error("deploy failed", { cause: new NodeMovedError("the node's registry 0x0d is not the approved 0xa1") })
		`)
		expect(r.stderr).toMatch(/refused: node: the node's registry 0x0d is not the approved 0xa1/)
		expect(r.status).toBe(2)
	}, 60_000)
})
