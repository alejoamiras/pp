import { readFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"
import { createWalletClient, type Hex, http } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { parseDeployment } from "../schema"
import { deployTransport, l1Chain } from "./wallet"

const G7 = JSON.parse(readFileSync(fileURLToPath(new URL("../../deployments/testnet-own-g7.json", import.meta.url)), "utf8"))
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
			...G7,
			network: { ...G7.network, l1Rpc: url, l1SendRpc: url },
			expected: { ...G7.expected, l1Deployer: account.address },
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
