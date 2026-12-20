import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, expect, it, onTestFinished } from "vitest"
import { anvilKey } from "../sandbox/constants"
import { LOCAL_PCR0_HASH } from "../../src/tee-hashes"
import { deployLocalTeeRegistry, isLoopbackRpc, LOCAL_TEE_L2_RECIPIENT, localTeePin } from "./local-tee"

type Call = { id: number; method: string }

/** A loopback JSON-RPC endpoint answering `eth_chainId` with `chainId` and every other method, batched or not, with an error, recording each method. */
async function endpoint(chainId: number) {
	const methods: string[] = []
	const server = createServer((req, res) => {
		let body = ""
		req.on("data", (chunk) => {
			body += chunk
		})
		req.on("end", () => {
			const parsed = JSON.parse(body) as Call | Call[]
			const answers = [parsed].flat().map(({ id, method }) => {
				methods.push(method)
				const answer =
					method === "eth_chainId" ? { result: `0x${chainId.toString(16)}` } : { error: { code: -32601, message: "refused" } }
				return { jsonrpc: "2.0", id, ...answer }
			})
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]))
		})
	})
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
	onTestFinished(() => new Promise<void>((ok) => server.close(() => ok())))
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, methods }
}

const deploy = (l1Rpc: string, aztecNode = l1Rpc) => deployLocalTeeRegistry({ l1Rpc, aztecNode, deployerKey: anvilKey(1) })

describe("deployLocalTeeRegistry", () => {
	it("takes only a loopback host as local", () => {
		for (const url of ["http://127.0.0.1:8545", "http://localhost:8545", "http://[::1]:8545"])
			expect(isLoopbackRpc(url), url).toBe(true)
		for (const url of [
			"http://10.0.0.1:8545",
			"http://127.0.0.2:8545",
			"http://localhost.example:8545",
			"https://rpc.sepolia.org",
			"127.0.0.1:8545",
		])
			expect(isLoopbackRpc(url), url).toBe(false)
	})

	it("refuses a non-loopback RPC before any request, and another chain before any send or node read", async () => {
		await expect(deploy("http://10.0.0.1:8545")).rejects.toThrow("over a loopback RPC only, not http://10.0.0.1:8545")
		const sepolia = await endpoint(11155111)
		await expect(deploy(sepolia.url)).rejects.toThrow("on chain 31337 only, not 11155111")
		expect(sepolia.methods).toEqual(["eth_chainId"])
		// The control: on 31337 the guard lets the run go on to its node read.
		const local = await endpoint(31337)
		await expect(deploy(local.url)).rejects.toThrow()
		expect(local.methods[0]).toBe("eth_chainId")
		expect(local.methods).toContain("aztec_getNodeInfo")
	})

	it("pins the registry it deploys to the local PCR0 hash the wallet allows only on the local stack", () => {
		const registry = "0x00000000000000000000000000000000000000AB"
		expect(localTeePin(registry)).toEqual({
			teeRegistry: registry.toLowerCase(),
			pcr0Hash: LOCAL_PCR0_HASH,
			teeL2Recipient: LOCAL_TEE_L2_RECIPIENT,
		})
	})
})
