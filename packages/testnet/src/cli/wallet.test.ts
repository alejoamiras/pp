import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { answerBlock, rpcServers } from "@pp/l1-http/testing"
import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import { createPublicClient, type Transport } from "viem"
import { afterEach, expect, it } from "vitest"
import { l1Bounded, l1Read } from "./wallet"

let servers = rpcServers()
afterEach(async () => {
	await servers.close()
	servers = rpcServers()
})

// l1Read carries every CLI's reads and the wallet's; l1Bounded is the pause's readers of the other pinned URLs.
const SITES: [string, (url: string) => Transport][] = [
	["l1Read", l1Read],
	["l1Bounded", l1Bounded],
]

it.each(SITES)("%s carries the bounded transport's key at bridge-core's L1 read bound", (_, build) => {
	expect(build("http://127.0.0.1:9")({}).config).toMatchObject({ key: BOUNDED_HTTP_KEY, timeout: L1_READ_TIMEOUT_MS })
})

it.each(SITES)("%s refuses a redirect: the endpoint it was sent to answers 307 and the target sees no request", async (_, build) => {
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
	const reads = createPublicClient({ transport: build(from), ccipRead: false })
	await expect(reads.getBlockNumber({ cacheTime: 0 })).rejects.toMatchObject({ name: "HttpRequestError" })
	expect(asked).toBeGreaterThan(0)
	expect(target).toBe(0)
})
