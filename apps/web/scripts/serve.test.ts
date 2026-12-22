import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { HEADER_FILE, securityHeaders } from "../src/build/headers.ts"
import { claimPort } from "./ports"
import { APP_ROOT, envWithout, scratchDir, startGroup } from "./proc"

const SIZE = 16_000_000
const ASSET = "/assets/big-Ab12Cd34.js"

/** `serve.ts` over a dist of an index and one large hashed asset, on a claimed loopback port. */
async function serving(): Promise<number> {
	const root = scratchDir("serve")
	onTestFinished(() => rmSync(root, { recursive: true, force: true }))
	const dist = join(root, "dist")
	mkdirSync(join(dist, "assets"), { recursive: true })
	mkdirSync(join(root, "circuits"))
	writeFileSync(join(dist, "index.html"), "<!doctype html><title>serve</title>")
	const target = { nodeUrl: "http://127.0.0.1:8080", l1RpcUrl: "http://127.0.0.1:8545", l1ChainId: 31337, rollupVersion: 1 }
	const headers = securityHeaders({ ...target, walletUrls: [], dataMode: "fixtures", connector: "fixture", stack: null })
	writeFileSync(join(dist, HEADER_FILE), JSON.stringify(headers))
	writeFileSync(join(dist, ASSET), Buffer.alloc(SIZE, 0x61))
	const { port, release } = await claimPort("serve-test")
	onTestFinished(release)
	const env = { ...envWithout(), PP_CIRCUITS_DIR: join(root, "circuits") }
	const server = startGroup(process.execPath, [join(APP_ROOT, "scripts/serve.ts"), "--outDir", dist, "--port", String(port)], {
		env,
		capture: true,
	})
	onTestFinished(() => server.stop())
	for (let waited = 0; !server.output().includes("serving"); waited += 50) {
		if (waited > 10_000) throw new Error(`serve did not start: ${server.output()}`)
		await new Promise((r) => setTimeout(r, 50))
	}
	return port
}

/** One GET over a raw socket; with `stallMs`, the client stops reading for that long after its first megabyte. */
function get(port: number, path: string, o: { accept?: string; stallMs?: number } = {}): Promise<{ head: string; body: number }> {
	return new Promise((done, fail) => {
		const socket = connect(port, "127.0.0.1")
		let head = ""
		let pending = Buffer.alloc(0)
		let body = 0
		let length = Number.POSITIVE_INFINITY
		let stalled = o.stallMs === undefined
		const end = () => {
			socket.destroy()
			done({ head, body })
		}
		socket.on("connect", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept: ${o.accept ?? "*/*"}\r\n\r\n`))
		socket.on("data", (chunk: Buffer) => {
			if (head === "") {
				pending = Buffer.concat([pending, chunk])
				const at = pending.indexOf("\r\n\r\n")
				if (at < 0) return
				head = pending.subarray(0, at).toString().toLowerCase()
				length = Number(/content-length: (\d+)/.exec(head)?.[1])
				body = pending.length - at - 4
			} else body += chunk.length
			if (!stalled && body >= 1_000_000) {
				stalled = true
				socket.pause()
				setTimeout(() => socket.resume(), o.stallMs)
			}
			if (body >= length) end()
		})
		socket.on("close", end)
		socket.on("error", fail)
	})
}

test("a client that stops reading for seven seconds still receives the whole file", async () => {
	const port = await serving()
	const stalled = await get(port, ASSET, { stallMs: 7_000 })
	expect(stalled.body).toBe(SIZE)
	const cache = async (path: string) => /cache-control: (.*)/.exec((await get(port, path, { accept: "text/html" })).head)?.[1] ?? null
	// The fallback answers a hashed name the build lacks with the index, which must never be kept.
	expect([await cache(ASSET), await cache("/"), await cache("/assets/gone-Zz99Yy88.js")]).toEqual([
		"public, max-age=31536000, immutable",
		null,
		null,
	])
}, 20_000)
