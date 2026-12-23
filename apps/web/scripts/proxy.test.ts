import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseSignedAspLists } from "@pp/bridge-core/asp-record"
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest"
import { HEADER_FILE, securityHeaders } from "../src/build/headers"
import { TARGET_FILE } from "../src/build/plugins"
import { SAME_ORIGIN } from "../src/build/same-origin"
import { sponsoredFpcAddress } from "../src/build/sponsored-fpc"
import { testnetTarget } from "../src/build/testnet"
import { latestRecordText, RECORD_LIMITS } from "../src/data/adapters/screened-record"
import { MAX_SNAPSHOT_BYTES } from "../src/data/adapters/snapshot-download"
import { browserTimer } from "../src/data/timer"
import { served } from "../src/test-utils/asp-record"
import { claimPort } from "./ports"
import { envWithout, scratchDir, startGroup } from "./proc"
import { bypassProxyForLoopback, forward, isProxyPath, type ProxyConfig, proxyRoute, USER_AGENT } from "./proxy"
import { CAPS, capOf } from "./proxy-caps"

const EP = "0x1111111111111111111111111111111111111111"
const C: ProxyConfig = { chainId: 11155111, entrypoint: EP, asp: "http://127.0.0.1:1", bot: "http://127.0.0.1:2", operator: false }

describe("proxyRoute", () => {
	test("maps each frozen route to its upstream and rebuilds the query", () => {
		const cases: [string, string][] = [
			["/bot/v1/snapshots/latest", "http://127.0.0.1:2/v1/snapshots/latest"],
			["/bot/v1/snapshots/42?label=7", "http://127.0.0.1:2/v1/snapshots/42"],
			["/bot/v1/records/latest", "http://127.0.0.1:2/v1/records/latest"],
			["/bot/v1/records/latest?sequence=3", "http://127.0.0.1:2/v1/records/latest"],
			[
				`/asp/association-set/root?chainId=11155111&entrypoint=${EP}`,
				`http://127.0.0.1:1/association-set/root?chainId=11155111&entrypoint=${EP}`,
			],
			[
				`/asp/association-set/leaves?entrypoint=${EP}&chainId=11155111`,
				`http://127.0.0.1:1/association-set/leaves?chainId=11155111&entrypoint=${EP}`,
			],
			["/asp/public-key", "http://127.0.0.1:1/public-key"],
			[
				`/asp/11155111/public/event-snapshot/payload?entrypoint=${EP}`,
				`http://127.0.0.1:1/11155111/public/event-snapshot/payload?entrypoint=${EP}`,
			],
			[`/asp/11155111/public/note-events?entrypoint=${EP}`, `http://127.0.0.1:1/11155111/public/note-events?entrypoint=${EP}`],
			[
				`/asp/11155111/public/note-events?entrypoint=${EP}&since=10&until=20`,
				`http://127.0.0.1:1/11155111/public/note-events?entrypoint=${EP}&since=10&until=20`,
			],
		]
		for (const [raw, url] of cases) expect(proxyRoute(raw, C)?.url, raw).toBe(url)
		// The kind picks the operator's allowance for a route; the bot has none.
		expect(
			cases.map(([raw]) => {
				const r = proxyRoute(raw, C)
				return r?.upstream === "asp" ? r.kind : `${r?.upstream} ${r?.kind}`
			}),
		).toEqual([
			"bot snapshots",
			"bot snapshots",
			"bot records",
			"bot records",
			"root",
			"leaves",
			"public-key",
			"snapshot",
			"note-events",
			"note-events",
		])
		// The entrypoint compares without case and goes up spelled as configured, so every spelling is one upstream URL.
		const mixed = { ...C, entrypoint: `0x${"aB".repeat(20)}` }
		for (const spelling of [`0x${"ab".repeat(20)}`, `0x${"AB".repeat(20)}`, `0x${"Ab".repeat(20)}`])
			expect(proxyRoute(`/asp/association-set/root?chainId=11155111&entrypoint=${spelling}`, mixed)?.url).toBe(
				`http://127.0.0.1:1/association-set/root?chainId=11155111&entrypoint=0x${"aB".repeat(20)}`,
			)
	})

	test("refuses every other target without decoding it", () => {
		const refused = [
			"http://evil.example/bot/v1/snapshots/latest",
			"//evil.example/bot/v1/snapshots/latest",
			"bot/v1/snapshots/latest",
			"/bot/v1/snapshots/0",
			"/bot/v1/snapshots/01",
			"/bot/v1/snapshots/123456789012345678901",
			"/bot/v1/snapshots/latest/",
			"/bot/v1/admin",
			"/bot/v1/records",
			"/bot/v1/records/",
			"/bot/v1/records/3",
			"/bot/v1/records/latest/",
			"/bot/v1/records/Latest",
			"/bot/v1/records/%6catest",
			"/bot/v1/record/latest",
			"/bot/v1/records/latest/../../snapshots/latest",
			"/bot/../asp/public-key",
			"/asp/admin/roots",
			"/asp/labels/5/status",
			"/asp/public-key?x=1",
			"/asp/public-key?",
			"/asp/public-key/",
			"/asp/%70ublic-key",
			"/asp/./public-key",
			"/asp/association-set/root",
			`/asp/association-set/root?chainId=1&entrypoint=${EP}`,
			`/asp/association-set/root?chainId=11155111&entrypoint=0x${"22".repeat(20)}`,
			`/asp/association-set/root?chainId=11155111&entrypoint=${EP}&extra=1`,
			`/asp/association-set/root?chainId=11155111&chainId=11155111&entrypoint=${EP}`,
			`/asp/association-set/root?chainId=11155111&entrypoint=${EP}&`,
			`/asp/association-set/root?chainId=11155111&entrypoint=${EP.slice(0, 41)}%31`,
			`/asp/1/public/event-snapshot/payload?entrypoint=${EP}`,
			`/asp/11155111/public/note-events?entrypoint=${EP}&since=-1`,
			`/asp/11155111/public/note-events?entrypoint=${EP}&since=1e3`,
			`/asp/11155111/public/note-events?entrypoint=${EP}&since=${"9".repeat(79)}`,
			`/asp/11155111/public/note-events?entrypoint=${EP}&since=1+2`,
			`/asp/11155111%2Fpublic/note-events?entrypoint=${EP}`,
			"/asp/11155111/public/yield-deposits",
		]
		for (const raw of refused) expect(proxyRoute(raw, C), raw).toBeNull()
	})

	// A cap below the page's own bound refuses an answer the page would take; the record's bound is the larger.
	test("caps each bot route at the page's own bound for what it reads there", () => {
		const capFor = (raw: string) => {
			const r = proxyRoute(raw, C)
			if (r === null) throw new Error(`${raw} is no route`)
			return capOf(r)
		}
		expect(capFor("/bot/v1/snapshots/latest")).toBe(MAX_SNAPSHOT_BYTES)
		expect(capFor("/bot/v1/records/latest")).toBe(RECORD_LIMITS.maxBytes)
		expect(RECORD_LIMITS.maxBytes).toBeGreaterThan(MAX_SNAPSHOT_BYTES)
		expect(capFor("/asp/public-key")).toBe(CAPS.asp)
	})

	test("claims its prefixes whether or not a route matches", () => {
		for (const raw of ["/asp", "/asp/", "/asp?x", "/bot/anything", "/asp/admin"]) expect(isProxyPath(raw), raw).toBe(true)
		for (const raw of ["/", "/aspx", "/assets/app.js", "/botany"]) expect(isProxyPath(raw), raw).toBe(false)
	})
})

/**
 * Every bot path the page's code builds, as a `${…botUrl…}/<path>` template, with each further `${…}` as a sample
 * value, and the file it is in. A bot URL built any other way escapes this list.
 */
function pageBotPaths(): Map<string, string> {
	const src = fileURLToPath(new URL("../src/", import.meta.url))
	const found = new Map<string, string>()
	for (const rel of readdirSync(src, { recursive: true }) as string[]) {
		if (!/\.tsx?$/.test(rel) || /\.test\.tsx?$|^test-utils\//.test(rel)) continue
		for (const m of readFileSync(join(src, rel), "utf8").matchAll(/\$\{[^{}`]*\bbotUrl\b[^{}`]*\}(\/[^`]*)`/g))
			found.set((m[1] as string).replace(/\$\{[^{}`]*\}/g, "1"), rel)
	}
	return found
}

// Fails when the page reads a bot path that serve does not route: a testnet page asks every one at its own origin.
test("every bot path the page builds from a botUrl template literal is a route of serve's proxy under /bot", () => {
	const paths = pageBotPaths()
	expect([...paths.keys()]).toEqual(expect.arrayContaining(["/v1/records/latest", "/v1/snapshots/1"]))
	for (const [path, file] of paths) {
		const r = proxyRoute(`${SAME_ORIGIN.bot}${path}`, C)
		expect(r?.upstream === "bot" ? r.url : null, `${file}: ${path}`).toBe(`${C.bot}${path}`)
	}
})

describe("forward", () => {
	let server: Server
	let base = ""
	const seen: IncomingHttpHeaders[] = []
	beforeAll(async () => {
		const routes: Record<string, (res: ServerResponse) => void> = {
			"/redirect": (res) => res.writeHead(302, { location: "http://evil.example/" }).end(),
			"/big": (res) => res.writeHead(200).end(Buffer.alloc(2048)),
			"/slow": (res) => setTimeout(() => res.writeHead(200).end("{}"), 2_000),
			"/stall": (res) => res.writeHead(200).write("{"),
			"/gzip": (res) => res.writeHead(200, { "content-encoding": "gzip" }).end(Buffer.alloc(16)),
		}
		server = createServer((req, res) => {
			seen.push(req.headers)
			const path = req.url ?? "/"
			const status = Number(/^\/status\/(\d+)$/.exec(path)?.[1] ?? 0)
			if (status) return res.writeHead(status, { "content-type": "application/json", "set-cookie": "a=b" }).end('{"s":1}')
			;(routes[path] ?? ((r: ServerResponse) => r.writeHead(404).end()))(res)
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	afterAll(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections()
				server.close(() => resolve())
			}),
	)

	test("passes the statuses the page acts on with their bodies, asking for JSON in no encoding as the app and nothing else", async () => {
		for (const status of [200, 400, 404, 501]) {
			const r = await forward(`${base}/status/${status}`)
			expect(r).toEqual({ ok: true, status, body: expect.any(Uint8Array) })
			if (r.ok) expect(Buffer.from(r.body).toString()).toBe('{"s":1}')
		}
		for (const h of seen) {
			expect(h.accept).toBe("application/json")
			expect(h["accept-encoding"]).toBe("identity")
			expect(h["user-agent"]).toBe(USER_AGENT)
			for (const name of ["cookie", "authorization", "origin", "referer", "x-forwarded-for"]) expect(h[name], name).toBeUndefined()
		}
	})

	test("fails every other status, a redirect, an encoded body, an overflow and a deadline, a stalled body included", async () => {
		expect(await forward(`${base}/status/500`)).toEqual({ ok: false, reason: "status 500" })
		expect(await forward(`${base}/status/401`)).toEqual({ ok: false, reason: "status 401" })
		expect(await forward(`${base}/redirect`)).toEqual({ ok: false, reason: "status 302" })
		expect(await forward(`${base}/gzip`)).toEqual({ ok: false, reason: "content-encoding gzip" })
		expect(await forward(`${base}/big`, { capBytes: 1024 })).toEqual({ ok: false, reason: "body over 1024 bytes" })
		for (const path of ["/slow", "/stall"]) {
			const started = Date.now()
			expect(await forward(`${base}${path}`, { deadlineMs: 200 }), path).toEqual({ ok: false, reason: "timeout" })
			expect(Date.now() - started).toBeLessThan(1_500)
		}
		expect(await forward("http://127.0.0.1:1/")).toMatchObject({ ok: false, reason: expect.stringMatching(/^unreachable/) })
	})

	test("sends one request per call: a dropped connection is not retried", async () => {
		let drop = false
		let requests = 0
		const flaky = createServer((req, res) => {
			requests++
			if (drop) req.socket.destroy()
			else res.writeHead(200, { "content-type": "application/json" }).end("{}")
		})
		await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", resolve))
		const url = `http://127.0.0.1:${(flaky.address() as AddressInfo).port}/`
		try {
			expect(await forward(url)).toMatchObject({ ok: true })
			drop = true
			expect(await forward(url)).toMatchObject({ ok: false })
			expect(requests).toBe(2)
		} finally {
			flaky.closeAllConnections()
			flaky.close()
		}
	})
})

describe("bypassProxyForLoopback", () => {
	test("adds 127.0.0.1 to both spellings of NO_PROXY, keeping what they named", () => {
		const env: NodeJS.ProcessEnv = { NO_PROXY: "example.com" }
		bypassProxyForLoopback(env)
		bypassProxyForLoopback(env)
		expect(env).toEqual({ NO_PROXY: "example.com,127.0.0.1", no_proxy: "127.0.0.1" })
	})
})

/** The committed testnet fixture with its bot at `botPort`, and the receipt and header set its build writes: what serve checks. */
async function testnetBuild(dir: string, botPort: number): Promise<{ file: string; outDir: string }> {
	const d = JSON.parse(readFileSync(new URL("../src/build/fixtures/testnet-own.json", import.meta.url), "utf8"))
	d.network.botPort = botPort
	const file = join(dir, "testnet-own.json")
	writeFileSync(file, JSON.stringify(d))
	const outDir = join(dir, "dist")
	mkdirSync(outDir, { recursive: true })
	const target = await testnetTarget(file, {}, await sponsoredFpcAddress())
	writeFileSync(join(outDir, TARGET_FILE), JSON.stringify(target))
	writeFileSync(join(outDir, HEADER_FILE), JSON.stringify(securityHeaders(target)))
	writeFileSync(join(outDir, "index.html"), "<!doctype html><title>testnet</title>")
	return { file, outDir }
}

// Fails if serve answers the page's record read with anything but the bot's own record, for then a testnet page has no
// record to send with though the bot holds one; if it caps a record below the page's bound; or if it forwards any other
// record path.
test("serve hands the page's record and snapshot reads to the bot, up to the page's bound, and no other record path", {
	timeout: 90_000,
}, async () => {
	const record = served()
	// The page's record, then one at the page's bound, which is above a snapshot's, then one a byte past it.
	const records: (string | Buffer)[] = [
		record,
		Buffer.alloc(RECORD_LIMITS.maxBytes, 0x20),
		Buffer.alloc(RECORD_LIMITS.maxBytes + 1, 0x20),
	]
	const seen: string[] = []
	const bot = createServer((req, res) => {
		seen.push(req.url ?? "")
		const body =
			req.url === "/v1/records/latest" ? records.shift() : req.url === "/v1/snapshots/latest" ? '{"sequence":"1"}' : undefined
		if (body === undefined) return res.writeHead(404).end()
		res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body)
	})
	await new Promise<void>((resolve) => bot.listen(0, "127.0.0.1", resolve))
	onTestFinished(() => new Promise<void>((resolve) => bot.close(() => resolve())))
	const dir = scratchDir("proxy-serve")
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
	const built = await testnetBuild(dir, (bot.address() as AddressInfo).port)
	const { port, release } = await claimPort("proxy-serve-test")
	onTestFinished(release)
	const serve = fileURLToPath(new URL("./serve.ts", import.meta.url))
	const args = [serve, "--outDir", built.outDir, "--port", String(port), "--deployment", built.file]
	const server = startGroup(process.execPath, args, { env: { ...envWithout(), PP_CIRCUITS_DIR: dir }, capture: true })
	onTestFinished(() => server.stop())
	await expect.poll(() => server.output(), { timeout: 30_000, interval: 100 }).toContain("serving")
	const page = `http://127.0.0.1:${port}`
	// This test's own requests to serve skip an ambient HTTP_PROXY, as serve's own forwards do.
	const ambient = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }
	onTestFinished(() => {
		for (const [name, value] of Object.entries(ambient))
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
	})
	bypassProxyForLoopback()
	// The page's own reader over the page's own origin, as a testnet build's bot URL names it.
	const text = await latestRecordText(`${page}/bot`, { fetch, timer: browserTimer, limits: RECORD_LIMITS })
	expect(text).toBe(record)
	expect(() => parseSignedAspLists(JSON.parse(text))).not.toThrow()
	const raw = { headers: { "accept-encoding": "identity" } }
	const atBound = await fetch(`${page}/bot/v1/records/latest`, raw)
	expect([atBound.status, (await atBound.arrayBuffer()).byteLength]).toEqual([200, RECORD_LIMITS.maxBytes])
	expect((await fetch(`${page}/bot/v1/records/latest`, raw)).status).toBe(502)
	expect((await fetch(`${page}/bot/v1/snapshots/latest`)).status).toBe(200)
	for (const path of ["/bot/v1/records/3", "/bot/v1/records/latest/", "/bot/v1/records"])
		expect((await fetch(`${page}${path}`)).status, path).toBe(404)
	expect(seen).toEqual(["/v1/records/latest", "/v1/records/latest", "/v1/records/latest", "/v1/snapshots/latest"])
})
