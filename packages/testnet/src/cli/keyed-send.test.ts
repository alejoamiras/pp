import { afterEach, expect, it } from "vitest"
import type { TestnetDeployment } from "../schema"
import { sendReads } from "./keyed-send"

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => {
	for (const s of servers.splice(0)) s.stop(true)
})

/** A loopback JSON-RPC endpoint answering block number `n`, which records each method it is asked. */
function endpoint(n: number): { url: string; asked: string[] } {
	const asked: string[] = []
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const body = (await req.json()) as { id: number; method: string }
			asked.push(body.method)
			return Response.json({ jsonrpc: "2.0", id: body.id, result: `0x${n.toString(16)}` })
		},
	})
	servers.push(server)
	return { url: `http://127.0.0.1:${server.port}`, asked }
}

it("reads where it sends: on the file's send endpoint, never on l1Rpc", async () => {
	const archive = endpoint(1)
	const send = endpoint(2)
	const d = { network: { l1ChainId: 11155111, l1Rpc: archive.url, l1SendRpc: send.url } } as TestnetDeployment
	expect(await sendReads(d).getBlockNumber()).toBe(2n)
	expect([archive.asked, send.asked]).toEqual([[], ["eth_blockNumber"]])
})
