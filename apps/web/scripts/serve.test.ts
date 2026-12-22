import { randomBytes } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { type IncomingHttpHeaders, request } from "node:http"
import { connect } from "node:net"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { expect, onTestFinished, test } from "vitest"
import { HEADER_FILE, securityHeaders } from "../src/build/headers.ts"
import { claimPort } from "./ports"
import { APP_ROOT, envWithout, scratchDir, startGroup } from "./proc"

const ASSET = "/assets/big-Ab12Cd34.js"
/** Half random: gzip halves it, and a stalled client still leaves megabytes queued. */
const BYTES = Buffer.concat([randomBytes(8_000_000), Buffer.alloc(8_000_000)])

/** A scratch dist of an index and one large asset, its policy built from `nodeUrl`. */
function build(nodeUrl: string, root = scratchDir("serve")): string {
	onTestFinished(() => rmSync(root, { recursive: true, force: true }))
	const dist = join(root, "dist")
	mkdirSync(join(dist, "assets"), { recursive: true })
	mkdirSync(join(root, "circuits"), { recursive: true })
	writeFileSync(join(dist, "index.html"), "<!doctype html><title>serve</title>")
	const target = { nodeUrl, l1RpcUrl: "http://127.0.0.1:8545", l1ChainId: 31337, rollupVersion: 1 }
	const headers = securityHeaders({ ...target, walletUrls: [], dataMode: "fixtures", connector: "fixture", stack: null })
	writeFileSync(join(dist, HEADER_FILE), JSON.stringify(headers))
	writeFileSync(join(dist, ASSET), BYTES)
	return root
}

/** `serve.ts` over `root`'s dist, on a claimed loopback port. */
async function serving(root: string): Promise<number> {
	const { port, release } = await claimPort("serve-test")
	onTestFinished(release)
	const env = { ...envWithout(), PP_CIRCUITS_DIR: join(root, "circuits") }
	const args = [join(APP_ROOT, "scripts/serve.ts"), "--outDir", join(root, "dist"), "--port", String(port)]
	const server = startGroup(process.execPath, args, { env, capture: true })
	onTestFinished(() => server.stop())
	for (let waited = 0; !server.output().includes("serving"); waited += 50) {
		if (waited > 10_000) throw new Error(`serve did not start: ${server.output()}`)
		await new Promise((r) => setTimeout(r, 50))
	}
	return port
}

type Answer = { status: number; headers: IncomingHttpHeaders; body: Buffer }

/** One request with no encoding asked for unless `headers` names one. */
function ask(port: number, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Answer> {
	return new Promise((done, fail) => {
		const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
			const chunks: Buffer[] = []
			res.on("data", (c: Buffer) => chunks.push(c))
			res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
		})
		req.on("error", fail)
		req.end()
	})
}

/** A gzip GET over a raw socket whose client stops reading for `stallMs` after its first megabyte. */
function stalledGet(port: number, path: string, stallMs: number): Promise<{ head: string; body: Buffer }> {
	return new Promise((done, fail) => {
		const socket = connect(port, "127.0.0.1")
		let head = ""
		let pending = Buffer.alloc(0)
		const chunks: Buffer[] = []
		let body = 0
		let length = Number.POSITIVE_INFINITY
		let stalled = false
		const end = () => {
			socket.destroy()
			done({ head, body: Buffer.concat(chunks) })
		}
		socket.on("connect", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept-Encoding: gzip\r\n\r\n`))
		socket.on("data", (chunk: Buffer) => {
			if (head === "") {
				pending = Buffer.concat([pending, chunk])
				const at = pending.indexOf("\r\n\r\n")
				if (at < 0) return
				head = pending.subarray(0, at).toString().toLowerCase()
				length = Number(/content-length: (\d+)/.exec(head)?.[1])
				chunk = pending.subarray(at + 4)
			}
			chunks.push(chunk)
			body += chunk.length
			if (!stalled && body >= 1_000_000) {
				stalled = true
				socket.pause()
				setTimeout(() => socket.resume(), stallMs)
			}
			if (body >= length) end()
		})
		socket.on("close", end)
		socket.on("error", fail)
	})
}

test("a client that stops reading the gzipped file for seven seconds still receives all of it", async () => {
	const port = await serving(build("http://127.0.0.1:8080"))
	const { head, body } = await stalledGet(port, ASSET, 7_000)
	expect(head).toContain("content-encoding: gzip")
	expect(gunzipSync(body).equals(BYTES)).toBe(true)
}, 40_000)

test("each form decodes to the file, and its ETag answers 304 until the bytes or the headers change", async () => {
	const root = build("http://127.0.0.1:8080")
	const port = await serving(root)
	const plain = await ask(port, ASSET)
	const etag = plain.headers.etag as string
	// Before this server has compressed anything.
	const cold = await ask(port, ASSET, { "Accept-Encoding": "gzip", "If-None-Match": etag })
	expect([cold.status, cold.body.length]).toEqual([304, 0])
	const gzip = await ask(port, ASSET, { "Accept-Encoding": "gzip" })
	const refused = await ask(port, ASSET, { "Accept-Encoding": "gzip;q=0" })
	expect([plain.body.equals(BYTES), gunzipSync(gzip.body).equals(BYTES), refused.body.equals(BYTES)]).toEqual([true, true, true])
	expect([plain.headers["content-encoding"], refused.headers["content-encoding"], gzip.headers.vary]).toEqual([
		undefined,
		undefined,
		"Accept-Encoding",
	])
	const heads = [await ask(port, ASSET, {}, "HEAD"), await ask(port, ASSET, { "Accept-Encoding": "gzip" }, "HEAD")]
	expect(heads.map((h) => Number(h.headers["content-length"]))).toEqual([plain.body.length, gzip.body.length])
	expect([gzip.headers.etag, plain.headers["cache-control"], (await ask(port, "/")).headers["cache-control"]]).toEqual([
		etag,
		"no-cache",
		"no-cache",
	])
	// The same bytes under another policy: a stored copy must not keep the old one.
	const changed = await serving(build("http://127.0.0.1:8081", root))
	const fresh = await ask(changed, ASSET, { "If-None-Match": etag })
	expect([fresh.status, fresh.body.equals(BYTES)]).toEqual([200, true])
}, 40_000)
