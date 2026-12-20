import { afterEach, expect, it } from "vitest"
import type { LocalAccount } from "viem"
import type { TestnetDeployment } from "../schema"
import { keyedSendIo, sendReads } from "./keyed-send"

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => {
	for (const s of servers.splice(0)) s.stop(true)
})

/** A loopback JSON-RPC endpoint answering block number `n`, or HTTP `status`, which records each method it is asked. */
function endpoint(n: number, status = 200): { url: string; asked: string[] } {
	const asked: string[] = []
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const body = (await req.json()) as { id: number; method: string }
			asked.push(body.method)
			if (status !== 200) return new Response("backend unavailable", { status })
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

it("broadcasts once: an endpoint's 500, which a read would retry, is the send's answer", async () => {
	const send = endpoint(0, 500)
	const d = {
		network: { l1ChainId: 11155111, l1Rpc: send.url, l1SendRpc: send.url },
		expected: { l1Deployer: "0x7473c0B7E59440401ec33A0b2b9263C98D92e270" },
	} as unknown as TestnetDeployment & { expected: { l1Deployer: string } }
	const io = keyedSendIo(
		{ d, l1: sendReads(d) },
		() => ({}) as LocalAccount,
		"unused",
		"test",
		() => {},
	)
	await expect(io.broadcast("0x02")).rejects.toThrow()
	expect(send.asked).toEqual(["eth_sendRawTransaction"])
})

it("asks l1Rpc, the read pool, only for history: the ledger's last send once the send endpoint has forgotten it", async () => {
	const archive = endpoint(1)
	const send = endpoint(2)
	const d = {
		network: { l1ChainId: 11155111, l1Rpc: archive.url, l1SendRpc: send.url },
		expected: { l1Deployer: "0x7473c0B7E59440401ec33A0b2b9263C98D92e270" },
	} as unknown as TestnetDeployment & { expected: { l1Deployer: string } }
	const io = keyedSendIo(
		{ d, l1: sendReads(d) },
		() => ({}) as LocalAccount,
		"unused",
		"test",
		() => {},
	)
	await io.history?.getTransactionReceipt({ hash: `0x${"ab".repeat(32)}` }).catch(() => undefined)
	expect([archive.asked, send.asked]).toEqual([["eth_getTransactionReceipt"], []])
})
