import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { withFileLock } from "@pp/run-isolation/lock"
import { type Hex, keccak256 } from "viem"
import { SendPath } from "./send-path.ts"
import { SENDER, STRANGER, signed, stub } from "./send-path.fixtures.ts"
import { type SendRelay, startSendRelay } from "./send-relay.ts"

const read = stub()
const send = stub()
let dir: string
let prevRegistry: string | undefined
let relay: SendRelay

beforeAll(async () => {
	const parent = join(homedir(), ".cache/pp/pp-env")
	await mkdir(parent, { recursive: true })
	dir = await mkdtemp(join(parent, "send-relay-test-"))
	prevRegistry = process.env.PP_PORTS_REGISTRY
	process.env.PP_PORTS_REGISTRY = join(dir, "ports.md")
	relay = await startSendRelay({
		readUrl: read.url,
		sendUrl: send.url,
		chainId: 11155111,
		senders: [SENDER.address],
		owner: "send-relay-test",
		budgetMs: 400,
		attemptTimeoutMs: 200,
		delayMs: 10,
		freshMs: 300,
		readBudgetMs: 400,
	})
})
afterAll(async () => {
	await relay.stop()
	read.stop()
	send.stop()
	if (prevRegistry === undefined) delete process.env.PP_PORTS_REGISTRY
	else process.env.PP_PORTS_REGISTRY = prevRegistry
	await rm(dir, { recursive: true, force: true })
})

async function call(method: string, params: unknown[], url = relay.url) {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
	})
	return (await res.json()) as { id: number; result?: unknown; error?: { code: number; message: string; data?: unknown } }
}
const admitAll = () =>
	send.set((m, p) => (m === "eth_sendRawTransaction" ? { result: keccak256(p[0] as `0x${string}`) } : { result: null }))
/**
 * Starts `r.stop()` while holding the registry's lock, which keeps it waiting on its port row's release
 * for `ms`, and counts every request of any method the send endpoint gets from the moment stop() begins.
 */
async function requestsWhileStopping(r: SendRelay, ms: number): Promise<number> {
	let stopping: Promise<void> | undefined
	let during = -1
	await withFileLock(`${join(dir, "ports.md")}.lock`, { staleMs: 15_000, waitMs: 1_000 }, async () => {
		const before = send.calls.length
		stopping = r.stop()
		await Bun.sleep(ms)
		during = send.calls.length - before
	})
	await stopping
	return during
}

describe("the send relay", () => {
	it("sends only eth_sendRawTransaction to the send endpoint, from a loopback port it registered", async () => {
		admitAll()
		read.set((m) => (m === "eth_chainId" ? { result: "0xaa36a7" } : { result: null }))
		const raw = await signed(1)
		expect(relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
		expect(await readFile(join(dir, "ports.md"), "utf8")).toContain(`| ${new URL(relay.url).port} | send-relay | send-relay-test |`)
		expect((await call("eth_chainId", [])).result).toBe("0xaa36a7")
		expect(await call("eth_sendRawTransaction", [raw])).toMatchObject({ id: 7, result: keccak256(raw) })
		expect([read.calls.filter((c) => c.method !== "eth_getTransactionByHash").map((c) => c.method), send.sends()]).toEqual([
			["eth_chainId"],
			[raw],
		])
	})

	it("never answers a sender's head nonce below one past its last receipt the relay served, and asks a failed estimate again just after it", async () => {
		admitAll()
		const raw = await signed(5)
		const hash = await call("eth_sendRawTransaction", [raw])
		let estimates = 0
		let receipt: unknown = {}
		read.set((m) => {
			if (m === "eth_getTransactionReceipt") return { result: receipt }
			if (m === "eth_getTransactionCount") return { result: "0x3" }
			if (m === "eth_estimateGas")
				return ++estimates < 3 ? { error: { code: -32000, message: "execution reverted" } } : { result: "0x5208" }
			return { result: null }
		})
		// Neither an empty object, another transaction's receipt, nor one with no hex block number is this one's.
		for (receipt of [
			{},
			{ transactionHash: `0x${"cd".repeat(32)}`, blockNumber: "0x1" },
			{ transactionHash: hash.result, blockNumber: "invalid" },
		])
			await call("eth_getTransactionReceipt", [hash.result])
		expect((await call("eth_getTransactionCount", [SENDER.address, "latest"])).result).toBe("0x3")
		receipt = { transactionHash: hash.result, blockNumber: "0x1", status: "0x1" }
		await call("eth_getTransactionReceipt", [hash.result])
		expect((await call("eth_getTransactionCount", [SENDER.address, "latest"])).result).toBe("0x6")
		expect((await call("eth_getTransactionCount", [SENDER.address, "0x2"])).result).toBe("0x3")
		expect((await call("eth_estimateGas", [{}])).result).toBe("0x5208")
		await Bun.sleep(350)
		estimates = 0
		expect((await call("eth_estimateGas", [{}])).error?.message).toBe("execution reverted")
	})

	it("answers a revert it asked again about as the revert, not as the refusal that followed it", async () => {
		admitAll()
		const hash = (await call("eth_sendRawTransaction", [await signed(7)])).result
		let estimates = 0
		read.set((m) => {
			if (m === "eth_getTransactionReceipt") return { result: { transactionHash: hash, blockNumber: "0x1" } }
			if (m === "eth_estimateGas") return ++estimates === 1 ? { error: { code: 3, message: "execution reverted" } } : { status: 503 }
			return { result: null }
		})
		await call("eth_getTransactionReceipt", [hash])
		expect([(await call("eth_estimateGas", [{}])).error?.message, estimates > 1]).toEqual(["execution reverted", true])
	})

	it("asks again a null receipt of a transaction it sent, and passes any other one at once", async () => {
		admitAll()
		const hash = (await call("eth_sendRawTransaction", [await signed(6)])).result
		let reads = 0
		read.set((m, p) =>
			m === "eth_getTransactionReceipt" && p[0] === hash && ++reads >= 3
				? { result: { transactionHash: hash, status: "0x1" } }
				: { result: null },
		)
		expect((await call("eth_getTransactionReceipt", [`0x${"11".repeat(32)}`])).result).toBeNull()
		expect([(await call("eth_getTransactionReceipt", [hash])).result, reads]).toEqual([{ transactionHash: hash, status: "0x1" }, 3])
	})

	it("asks again a read the endpoint refused, and gives up inside the read budget with an answer no client retry repeats", async () => {
		let n = 0
		read.set((m) => (m === "eth_blockNumber" ? (++n < 3 ? { status: 503 } : { result: "0x10" }) : { result: null }))
		expect((await call("eth_blockNumber", [])).result).toBe("0x10")
		read.set(() => ({ error: { code: -32005, message: "rate limit exceeded" } }))
		expect((await call("eth_blockNumber", [])).error).toMatchObject({ code: -32000, data: "-32005 rate limit exceeded" })
	})

	it("passes a final send answer through as the endpoint gave it", async () => {
		send.set(() => ({ error: { code: -32003, message: "insufficient funds for gas * price + value" } }))
		expect((await call("eth_sendRawTransaction", [await signed(9)])).error).toEqual({
			code: -32003,
			message: "insufficient funds for gas * price + value",
		})
		expect(relay.failures().at(-1)?.kind).toBe("final")
	})

	it("drops its port row and stops listening when stopped", async () => {
		const other = await startSendRelay({
			readUrl: read.url,
			sendUrl: send.url,
			chainId: 11155111,
			senders: [],
			owner: "send-relay-test-2",
		})
		await other.stop()
		await other.stop()
		expect(await readFile(join(dir, "ports.md"), "utf8")).not.toContain("send-relay-test-2")
		await expect(fetch(other.url, { method: "POST", body: "{}" })).rejects.toThrow()
	})

	it("leaves a caller's path open when stopped, and its claims span the relay's sends and the caller's", async () => {
		admitAll()
		const path = new SendPath({ readUrl: read.url, sendUrl: send.url, chainId: 11155111, senders: [SENDER.address], delayMs: 10 })
		const shared = await startSendRelay({ path, owner: "send-relay-test-3" })
		expect((await call("eth_sendRawTransaction", [await signed(30)], shared.url)).result).toBe(keccak256(await signed(30)))
		await shared.stop()
		const other = await SENDER.signTransaction({
			chainId: 11155111,
			type: "eip1559",
			nonce: 30,
			gas: 21_000n,
			maxFeePerGas: 3n,
			maxPriorityFeePerGas: 1n,
			to: STRANGER.address,
		})
		await expect(path.send(other)).rejects.toThrow(/would reuse nonce 30/)
		expect(await path.send(await signed(31))).toBe(keccak256(await signed(31)))
		path.close()
	})
	it("forwards nothing more from a send backing off after a 429 once stop() begins, the port release held up, and leaves the caller's path open", async () => {
		read.set(() => ({ result: null }))
		send.set((m) => (m === "eth_sendRawTransaction" ? { status: 429 } : { result: null }))
		const path = new SendPath({
			readUrl: read.url,
			sendUrl: send.url,
			chainId: 11155111,
			senders: [SENDER.address],
			delayMs: 100,
			budgetMs: 10_000,
		})
		const r = await startSendRelay({ path, owner: "send-relay-test-4" })
		const sending = call("eth_sendRawTransaction", [await signed(40)], r.url).catch(() => undefined)
		// The second refusal starts a 200 ms backoff; stop() lands inside it.
		while (send.sends().length < 2) await Bun.sleep(10)
		await Bun.sleep(30)
		expect(await requestsWhileStopping(r, 1_000)).toBe(0)
		await sending
		admitAll()
		expect(await path.send(await signed(41))).toBe(keccak256(await signed(41)))
		path.close()
	})

	it("pushes an admitted send the read endpoint never shows no more once stop() begins, the port release held up", async () => {
		admitAll()
		read.set(() => ({ result: null }))
		const path = new SendPath({
			readUrl: read.url,
			sendUrl: send.url,
			chainId: 11155111,
			senders: [SENDER.address],
			visibilityMs: 100,
			visibilityPollMs: 10,
		})
		const r = await startSendRelay({ path, owner: "send-relay-test-5" })
		const raw = await signed(50)
		expect((await call("eth_sendRawTransaction", [raw], r.url)).result).toBe(keccak256(raw))
		// Unseen on the read endpoint, the same bytes go again every 100 ms; stop() begins after the first re-push.
		while (send.sends().length < 2) await Bun.sleep(5)
		expect(await requestsWhileStopping(r, 600)).toBe(0)
		expect(await path.visible(keccak256(raw))).toBeUndefined()
		path.close()
	})

	it("asks again only a 429 or a 5xx read, at a doubling wait inside its budget, and passes any other status as it came", async () => {
		for (const status of [429, 500]) {
			let n = 0
			read.set(() => (++n === 1 ? { status } : { result: "0x10" }))
			expect([(await call("eth_blockNumber", [])).result, n]).toEqual(["0x10", 2])
		}
		read.set(() => ({ status: 499, body: "nope" }))
		const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] })
		const res = await fetch(relay.url, { method: "POST", body })
		expect([res.status, await res.text(), read.calls.length]).toEqual([499, "nope", 1])
		for (const body of ["garbage", "null", "[1]", '"x"']) {
			read.set(() => ({ body }))
			expect((await call("eth_blockNumber", [])).error?.data).toBe("an unreadable body")
		}
		read.set(() => ({ error: { code: -32005 } as never }))
		expect((await call("eth_blockNumber", [])).error?.data).toBe("-32005 ")
		read.set(() => ({ hangMs: 1_000, result: "0x10" }))
		expect((await call("eth_blockNumber", [])).error?.message).toBe("eth_blockNumber was not answered within 400 ms")
		read.set(() => ({ status: 503 }))
		const t0 = Date.now()
		await call("eth_blockNumber", [])
		const elapsed = Date.now() - t0
		expect([read.calls.length <= 7, elapsed >= 300 && elapsed < 550]).toEqual([true, true])
	})

	it("refuses a send with no raw transaction, and answers an envelope refusal as its own error, kept among its failures", async () => {
		for (const params of [undefined, [5]])
			expect((await call("eth_sendRawTransaction", params as never)).error?.message).toBe("refused: no raw transaction")
		const wrongChain = await call("eth_sendRawTransaction", [await signed(60, 1)])
		expect([wrongChain.error?.code, wrongChain.error?.message]).toEqual([-32000, expect.stringContaining("is for chain 1,")])
		expect(relay.failures().at(-1)?.kind).toBe("envelope")
	})

	it("floors a head count only from below, from receipts in a hex block of its own sends in any order, and passes odd queries", async () => {
		admitAll()
		const raws = [await signed(60), await signed(61), await signed(62)]
		const [h60, h61, h62] = raws.map((r) => keccak256(r)) as [Hex, Hex, Hex]
		for (const raw of raws) await call("eth_sendRawTransaction", [raw])
		let [block, count, reads] = ["z0x1", "0x7", 0]
		read.set((m, p) => {
			reads++
			if (m === "eth_getTransactionCount") return { result: count }
			const hash = p?.[0] as Hex
			if (m === "eth_getTransactionReceipt" && [h60, h61, h62].includes(hash))
				return { result: { transactionHash: hash, blockNumber: block } }
			return { result: m === "eth_estimateGas" ? "0x5208" : null }
		})
		const receipt = (hash: Hex) => call("eth_getTransactionReceipt", [hash])
		const head = async (who = SENDER.address) => (await call("eth_getTransactionCount", [who, "latest"])).result
		const [landed, before] = [relay.landed(), relay.lastProgressAt()]
		for (block of ["z0x1", "0x1z"]) await receipt(h60)
		expect(relay.landed()).toBe(landed)
		block = "0x1"
		await Bun.sleep(5)
		await receipt(h60)
		const progress = relay.lastProgressAt()
		expect([relay.landed(), progress > before]).toEqual([landed + 1, true])
		count = "0x3D"
		expect(await head()).toBe("0x3D")
		count = "0x40"
		expect(await head()).toBe("0x40")
		count = undefined as never
		expect(await head()).toBeUndefined()
		await Bun.sleep(5)
		await receipt(h60)
		expect(relay.lastProgressAt()).toBe(progress)
		await receipt(h62)
		await receipt(h61)
		count = "0x3e"
		expect([await head(), await head(STRANGER.address)]).toEqual(["0x3f", "0x3e"])
		reads = 0
		const odd = [
			["eth_getTransactionCount", undefined],
			["eth_getTransactionCount", [5, "latest"]],
			["eth_getTransactionReceipt", undefined],
			["eth_getTransactionReceipt", [5]],
			["eth_getTransactionReceipt", [`0x${"11".repeat(32)}`]],
			["eth_estimateGas", [{}]],
		] as const
		for (const [method, params] of odd) expect((await call(method, params as never)).error).toBeUndefined()
		expect(reads).toBe(odd.length)
	})

	it("answers POST only and a batch with a batch, and on stop cuts a pending call and closes a path it made", async () => {
		read.set((m) => ({ result: m === "eth_chainId" ? "0xaa36a7" : "0x10" }))
		expect((await fetch(relay.url)).status).toBe(405)
		const batch = [1, 2].map((id) => ({ jsonrpc: "2.0", id, method: id === 1 ? "eth_chainId" : "eth_blockNumber", params: [] }))
		expect(await (await fetch(relay.url, { method: "POST", body: JSON.stringify(batch) })).json()).toEqual([
			{ jsonrpc: "2.0", id: 1, result: "0xaa36a7" },
			{ jsonrpc: "2.0", id: 2, result: "0x10" },
		])
		const own = await startSendRelay({
			readUrl: read.url,
			sendUrl: send.url,
			chainId: 11155111,
			senders: [SENDER.address],
			owner: "send-relay-test-6",
		})
		expect((await call("eth_blockNumber", [], own.url)).result).toBe("0x10")
		read.set(() => ({ hangMs: 1_500, result: "0x10" }))
		const pending = call("eth_blockNumber", [], own.url).then(
			() => "answered",
			() => "cut",
		)
		while (read.calls.length === 0) await Bun.sleep(5)
		const registry = join(dir, "ports.md")
		const row = (await readFile(registry, "utf8")).split("\n").find((l) => l.includes("send-relay-test-6")) as string
		const t0 = Date.now()
		await own.stop()
		expect([Date.now() - t0 < 1_000, await pending]).toEqual([true, "cut"])
		// The same owner holding the same port again, as another relay of this process may: a second stop leaves its row.
		await appendFile(registry, `${row}\n`)
		await own.stop()
		expect(await readFile(registry, "utf8")).toContain(row)
		admitAll()
		await expect(own.path.send(await signed(70))).rejects.toThrow("the send path closed")
	})
})
