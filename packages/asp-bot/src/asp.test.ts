import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { deflateRawSync, gzipSync } from "node:zlib"
import { BN254_P } from "@pp/bridge-spec"
import { MAX_LEAVES } from "@pp/label-paths"
import { afterEach, describe, expect, it, vi } from "vitest"
import pkg from "../package.json" with { type: "json" }
import {
	BOT_PRODUCT,
	DEFAULT_USER_AGENT,
	fetchLeaves,
	fetchRoot,
	fetchScopedLeaves,
	fetchScopedRoot,
	isBotUserAgent,
	MAX_BODY_BYTES,
} from "./asp"
import { errorText } from "./error-text"

const SCOPE = { chainId: 11155111, entrypoint: "0x3191ed61bc961667f368600caf147f08cffa2559" } as const
const servers: { close(): void; closeAllConnections(): void }[] = []

async function api(handle: (req: IncomingMessage, res: ServerResponse) => void) {
	const requests: IncomingMessage[] = []
	const server = createServer((req, res) => {
		requests.push(req)
		handle(req, res)
	})
	servers.push(server)
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests }
}

const json = (body: unknown) => (_: IncomingMessage, res: ServerResponse) =>
	res.writeHead(200, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body))

const encoded = (body: Buffer, encoding: string) => (_: IncomingMessage, res: ServerResponse) =>
	res.writeHead(200, { "content-encoding": encoding, "content-length": String(body.length) }).end(body)

const failure = async (p: Promise<unknown>) =>
	(
		(await p.then(
			() => new Error("resolved"),
			(e: unknown) => e,
		)) as Error
	).message

afterEach(() => {
	vi.restoreAllMocks()
	for (const s of servers.splice(0)) {
		s.closeAllConnections()
		s.close()
	}
})

describe("the ASP API client", () => {
	it("names the bot in every request, scoped by chainId and entrypoint, and refuses a name without it", async () => {
		const asp = await api(json({ leaves: ["1", "22"], root: "333" }))
		expect(await fetchScopedLeaves(asp.url, SCOPE)).toEqual([1n, 22n])
		expect(await fetchScopedRoot(asp.url, SCOPE, { userAgent: "pp-aztec-bridge-bot/9 (a)" })).toBe(333n)
		const query = "chainId=11155111&entrypoint=0x3191ed61bc961667f368600caf147f08cffa2559"
		expect(asp.requests.map((r) => ({ path: r.url, ua: r.headers["user-agent"] }))).toEqual([
			{ path: `/association-set/leaves?${query}`, ua: DEFAULT_USER_AGENT },
			{ path: `/association-set/root?${query}`, ua: "pp-aztec-bridge-bot/9 (a)" },
		])
		expect(DEFAULT_USER_AGENT).toBe(`pp-aztec-bridge-bot/${pkg.version}`)
		for (const userAgent of ["", "pp-aztec-bridge-bot-extra", "curl/8"])
			expect(await failure(fetchLeaves(asp.url, { userAgent }))).toBe(
				"association-set/leaves: the User-Agent must start with pp-aztec-bridge-bot",
			)
		expect(asp.requests).toHaveLength(2)
	})

	it("fails in fixed words that a log line carries whole, and never the API's text", async () => {
		const asp = await api((_, res) => res.writeHead(503).end(`upstream ${"https://user:key@gw.example"} said no`))
		const logged = await fetchRoot(asp.url).catch(errorText)
		expect(logged).toBe("association-set/root: HTTP 503")
	})

	it("sends one request per call: no redirect is followed, and a dropped connection is not retried", async () => {
		const elsewhere = await api(json({ leaves: [] }))
		const moved = await api((_, res) => res.writeHead(302, { location: `${elsewhere.url}/association-set/leaves` }).end())
		await expect(fetchScopedLeaves(moved.url, SCOPE)).rejects.toThrow()
		expect(elsewhere.requests).toHaveLength(0)
		let drop = false
		const flaky = await api((req, res) => (drop ? req.socket.destroy() : json({ leaves: ["1"] })(req, res)))
		await fetchLeaves(flaky.url)
		drop = true
		expect(await failure(fetchLeaves(flaky.url))).toBe("association-set/leaves: the request failed")
		expect(flaky.requests).toHaveLength(2)
	})

	it("refuses an answer over the cap, declared, streamed or inflated, and a body that stalls", async () => {
		const declared = await api((_, res) => res.writeHead(200, { "content-length": String(MAX_BODY_BYTES + 1) }).flushHeaders())
		await expect(fetchLeaves(declared.url)).rejects.toThrow(`exceeds ${MAX_BODY_BYTES} bytes`)
		const mib = "x".repeat(2 ** 20)
		const streamed = await api((_, res) => {
			res.writeHead(200)
			for (let sent = 0; sent <= MAX_BODY_BYTES; sent += mib.length) res.write(mib)
			res.end()
		})
		await expect(fetchLeaves(streamed.url)).rejects.toThrow(`exceeds ${MAX_BODY_BYTES} bytes`)
		const bomb = await api(encoded(gzipSync(Buffer.alloc(MAX_BODY_BYTES + 1, 0x20)), "gzip"))
		await expect(fetchLeaves(bomb.url)).rejects.toThrow(`exceeds ${MAX_BODY_BYTES} bytes`)
		const stalled = await api((_, res) => res.writeHead(200).write('{"leaves":['))
		expect(await failure(fetchLeaves(stalled.url, { timeoutMs: 200 }))).toBe("association-set/leaves: timed out")
	})

	it("asks for an unencoded answer, inflates a gzip one, and refuses an encoding it cannot read", async () => {
		const gz = await api(encoded(gzipSync(JSON.stringify({ leaves: ["7"] })), "gzip"))
		expect(await fetchLeaves(gz.url)).toEqual([7n])
		expect(gz.requests[0]?.headers["accept-encoding"]).toBe("identity")
		const raw = await api(encoded(deflateRawSync(JSON.stringify({ leaves: ["8"] })), "deflate"))
		expect(await fetchLeaves(raw.url)).toEqual([8n])
		const corrupt = await api(encoded(Buffer.from("not gzip"), "gzip"))
		expect(await failure(fetchLeaves(corrupt.url))).toBe("association-set/leaves: the answer could not be inflated")
		// Brackets and commas inside strings are not structure, and a byte-order mark is not text.
		const quoted = await api(json(`\uFEFF{"note":"${"[,".repeat(40)}","leaves":["9"]}`))
		expect(await fetchLeaves(quoted.url)).toEqual([9n])
		const odd = await api(encoded(Buffer.from("{}"), "compress"))
		expect(await failure(fetchLeaves(odd.url))).toBe("association-set/leaves: unsupported content-encoding")
	})

	it("bounds the leaf count and the nesting before parsing, and the count again after", async () => {
		const parse = vi.spyOn(JSON, "parse")
		const commas = await api(
			json(
				`{"leaves":[${Array(MAX_LEAVES + 18)
					.fill('"1"')
					.join(",")}]}`,
			),
		)
		await expect(fetchLeaves(commas.url)).rejects.toThrow(`more than ${MAX_LEAVES} entries`)
		const nested = await api(json(`{"leaves":${"[".repeat(100_000)}`))
		await expect(fetchLeaves(nested.url)).rejects.toThrow("more than 16 containers")
		const deepRoot = await api(json(`{"root":"1","x":${"[".repeat(100_000)}`))
		await expect(fetchScopedRoot(deepRoot.url, SCOPE)).rejects.toThrow("more than 16 containers")
		expect(parse).not.toHaveBeenCalled()
		const one = await api(json({ leaves: Array(MAX_LEAVES + 1).fill("1") }))
		await expect(fetchLeaves(one.url)).rejects.toThrow(`more than ${MAX_LEAVES} leaves`)
	})

	it("never quotes the answer or the URL, and takes only field elements", async () => {
		const broken = await api(json('{"leaves": ["k3y"'))
		expect(await failure(fetchLeaves(broken.url))).toBe("association-set/leaves: the answer is not JSON")
		const p = await api(json({ leaves: ["1", String(BN254_P)] }))
		expect(await failure(fetchLeaves(p.url))).toBe("association-set/leaves: a leaf is outside [1, p)")
		expect(await failure(fetchLeaves("http://user:k3y@asp.invalid"))).toBe("association-set/leaves: the request failed")
		for (const [root, want] of [
			["0xabc", 0xabcn],
			[`0x${"f".repeat(64)}`, 2n ** 256n - 1n],
		] as const)
			expect(await fetchScopedRoot((await api(json({ root }))).url, SCOPE)).toBe(want)
		// " 0x12" is a root BigInt would read, but not one of the two spellings.
		for (const root of [5, `0x${"f".repeat(65)}`, "1".repeat(79), "-1", null, " 0x12"])
			await expect(fetchScopedRoot((await api(json({ root }))).url, SCOPE)).rejects.toThrow("not a decimal or 0x root")
	})

	it("takes leaves only as a list of decimal strings of field elements from 1, up to the list limit itself", async () => {
		const leavesOf = async (body: unknown) => failure(fetchLeaves((await api(json(body))).url))
		// A JSON number past 2^53 is still decimal digits once stringified, with its value already rounded.
		for (const body of [{}, { leaves: "1" }, { leaves: ["1", "0x10"] }, { leaves: [5] }])
			expect(await leavesOf(body), JSON.stringify(body)).toBe("association-set/leaves: not a list of decimal strings")
		expect(await leavesOf({ leaves: ["1", "0"] })).toBe("association-set/leaves: a leaf is outside [1, p)")
		const full = await api(json({ leaves: Array(MAX_LEAVES).fill("1") }))
		expect(await fetchLeaves(full.url)).toHaveLength(MAX_LEAVES)
	})

	it("reads an answer of exactly the cap, declared and streamed", async () => {
		const body = Buffer.from(`{"leaves":["1"]}`.padEnd(MAX_BODY_BYTES, " "))
		// writeHead without a length would send it chunked, declaring nothing.
		const asp = await api((_, res) => res.writeHead(200, { "content-length": String(body.length) }).end(body))
		expect(await fetchLeaves(asp.url)).toEqual([1n])
		expect(asp.requests).toHaveLength(1)
	})

	it("resolves the endpoint below the API's path, with or without its trailing slash", async () => {
		const asp = await api(json({ leaves: ["1"] }))
		for (const base of [`${asp.url}/v1`, `${asp.url}/v1/`]) await fetchLeaves(base)
		expect(asp.requests.map((r) => r.url)).toEqual(["/v1/association-set/leaves", "/v1/association-set/leaves"])
	})
})

describe("isBotUserAgent", () => {
	it("takes the bot's product token up to 128 characters, and refuses anything that is not a string", () => {
		const of = (length: number) => `${BOT_PRODUCT}/${"1".repeat(length - BOT_PRODUCT.length - 1)}`
		expect([isBotUserAgent(of(128)), isBotUserAgent(of(129))]).toEqual([true, false])
		for (const ua of [undefined, null, 128, ["pp-aztec-bridge-bot"]]) expect(isBotUserAgent(ua), String(ua)).toBe(false)
	})
})
