import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { answerBlock, rpcServers } from "@pp/l1-http/testing"
import { expect, it, onTestFinished } from "vitest"
import { L1_READ_TIMEOUT_MS, l1Client } from "./l1"

it("reads L1 over the bounded transport, each attempt within 10 s, body included, with viem's three retries", () => {
	expect(L1_READ_TIMEOUT_MS).toBe(10_000)
	const client = l1Client("http://127.0.0.1:9")
	expect(client.transport).toMatchObject({ key: BOUNDED_HTTP_KEY, timeout: L1_READ_TIMEOUT_MS, retryCount: 3 })
	expect(client.ccipRead).toBe(false)
})

it("refuses a redirect: the endpoint answers 307 and its target sees no request", async () => {
	const servers = rpcServers()
	onTestFinished(() => servers.close())
	let target = 0
	let asked = 0
	const to = await servers.serve(({ id }, res) => {
		target++
		answerBlock(res, id)
	})
	const from = await servers.serve((_req, res) => {
		asked++
		res.writeHead(307, { location: `${to}/` }).end()
	})
	await expect(l1Client(from).getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ name: "HttpRequestError" })
	expect(asked).toBeGreaterThan(0)
	expect(target).toBe(0)
})
