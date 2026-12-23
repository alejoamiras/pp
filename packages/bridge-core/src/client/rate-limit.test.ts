import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { toHex } from "viem"
import { expect, it, onTestFinished } from "vitest"
import { l1Reader } from "./bridge-client"
import { bridgedReceipts, type ResolverDeployment } from "./resolve"
import { LOCAL_TIMING } from "./timing"

const D: ResolverDeployment = {
	portal: "0x00000000000000000000000000000000000000a1",
	chainId: 31337,
	hub: toHex(0x0b5n, { size: 32 }),
	rollupVersion: 1n,
	asset: "0x00000000000000000000000000000000000000c3",
	poolVault: "0x00000000000000000000000000000000000000d4",
	deployBlock: 100n,
}

/** viem's own attempts at a read: its first and its three retries. */
const VIEM_ATTEMPTS = 4

/**
 * A JSON-RPC endpoint over loopback HTTP: an empty chain at `head`, whose first `refused` log reads are answered 429,
 * with no Retry-After, as a keyless gateway's rate limiter answers a page that went over its rate.
 */
async function limitedEndpoint(refused: number, head = D.deployBlock + 2_500n) {
	const seen = { refused: 0, served: 0 }
	const server = createServer((req, res) => {
		let body = ""
		req.on("data", (chunk) => {
			body += chunk
		})
		req.on("end", () => {
			const { id, method } = JSON.parse(body) as { id: number; method: string }
			if (method === "eth_getLogs" && seen.refused < refused) {
				seen.refused++
				res.writeHead(429, { "content-type": "application/json" }).end('{"error":"rate limited"}')
				return
			}
			seen.served++
			const result = method === "eth_blockNumber" ? toHex(head) : method === "eth_getLogs" ? [] : null
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }))
		})
	})
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
	onTestFinished(() => new Promise<void>((ok) => server.close(() => ok())))
	return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

it("a claim's scan of the portal rides out more rate refusals in a row than viem's own attempts", async () => {
	const { seen, url } = await limitedEndpoint(VIEM_ATTEMPTS + 1)
	await expect(bridgedReceipts(l1Reader(url, LOCAL_TIMING), D, [11n])).resolves.toEqual([])
	expect(seen.refused).toBe(VIEM_ATTEMPTS + 1)
}, 15_000)
