import { L1_READ_TIMEOUT_MS } from "@pp/bridge-core/timing"
import { BOUNDED_HTTP_KEY } from "@pp/l1-http"
import { answerBlock, rpcServers } from "@pp/l1-http/testing"
import { createPublicClient, type Transport, zeroAddress } from "viem"
import { afterEach, expect, it } from "vitest"
import { l1Bounded, l1Read, l1Readers } from "./wallet"

let servers = rpcServers()
afterEach(async () => {
	await servers.close()
	servers = rpcServers()
})

it.each([
	["l1Read", l1Read],
	["l1Bounded", l1Bounded],
] as [string, (url: string) => Transport][])("%s carries the bounded transport's key at bridge-core's L1 read bound", (_, build) => {
	expect(build("http://127.0.0.1:9")({}).config).toMatchObject({ key: BOUNDED_HTTP_KEY, timeout: L1_READ_TIMEOUT_MS })
})

// l1Read carries every CLI's reads and the wallet's, a block read through laggingTolerant's retry here; l1Readers are
// the pause's readers of the other pinned URLs.
const READS: [string, (url: string) => Promise<unknown>][] = [
	["l1Read", (url) => createPublicClient({ transport: l1Read(url), ccipRead: false }).getBalance({ address: zeroAddress })],
	["l1Readers", (url) => l1Readers([url])[0]!.getTransactionCount({ address: zeroAddress })],
]

it.each(READS)("%s refuses a redirect: the endpoint it was sent to answers 307 and the target sees no request", async (_, read) => {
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
	await expect(read(from)).rejects.toMatchObject({ name: "HttpRequestError" })
	expect(asked).toBeGreaterThan(0)
	expect(target).toBe(0)
})
