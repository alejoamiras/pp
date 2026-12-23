/**
 * The app's own server for a built `dist/`: every answer carries the build's `security-headers.json`
 * (a missing or invalid one stops it before it listens), unknown routes fall back to `index.html`, and
 * `/<cid>` serves the three proving files of each circuit the app proves, so pool-client's artifact
 * gateway is the page's own origin: the spend's, and the deposit's unless `--deployment` names an
 * operator's pool, whose page has no deposit. Any other pinned file answers as an unknown route.
 * Those files are read only from `PP_CIRCUITS_DIR` (the pool checkout's circuit builds, which the e2e
 * kit takes from the local stack's CLI) and checked against the pinned manifest before the first byte
 * leaves; they are GPL and never part of a build. It refuses to start unless that names an absolute
 * directory; a directory without the files answers 503 on their routes and serves everything else.
 * Every file, proving files included, goes gzipped to a client that accepts gzip, and is revalidated
 * by an ETag of its bytes and headers, so a reload fetches only what changed.
 *
 * With `--deployment <file>` (a testnet build) it also proxies the ASP bot and the pool's ASP under
 * `/bot/` and `/asp/` (see `proxy.ts`). It then binds 127.0.0.1 only, refuses a build that is not the
 * one for that file, and answers only a Host of `localhost:<port>` or `127.0.0.1:<port>`, so a page
 * that points its own name at the forwarded port reads nothing. `--claim` registers the port in the
 * host registry for as long as the server runs.
 *
 * Usage: PP_CIRCUITS_DIR=<dir> bun scripts/serve.ts [--outDir dist] [--host 127.0.0.1] --port <n> [--strictPort]
 *   [--deployment <file> [--claim]]
 * (the port is always strict: a taken port is an error, never another port).
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { extname, isAbsolute, join, normalize, relative, resolve } from "node:path"
import { parseArgs, promisify } from "node:util"
import { gzip } from "node:zlib"
import { createArtifacts, type PinnedCircuit } from "@pp/pool-client/circuits"
import { claimRows, releaseRows } from "@pp/run-isolation/ports"
import { HEADER_FILE, parseHeaderFile, type SecurityHeaders } from "../src/build/headers.ts"
import { DEPOSIT_CIRCUIT, DEPOSIT_PINS, PROVED_CIRCUIT, PROVED_PINS } from "../src/data/adapters/circuit.ts"
import { APP_ROOT } from "./proc"
import { TARGET_FILE } from "../src/build/plugins.ts"
import { aspAllowance } from "./asp-allowance"
import { bypassProxyForLoopback, type Forwarded, forward, isProxyPath, type ProxyConfig, proxyRoute, UPSTREAM_DOWN } from "./proxy"
import { CAPS, capOf } from "./proxy-caps"
import { loadTestnetServing } from "./testnet-serve"

type Getter = "getWasm" | "getProvingKey" | "getVerificationKey"
const FILES = [
	["wasm", "getWasm"],
	["provingKey", "getProvingKey"],
	["verificationKey", "getVerificationKey"],
] as const

type Pinned = ReadonlyMap<string, { circuit: string; get: Getter }>

/** Each served circuit's cids to the getter that yields its verified bytes. */
function pinnedRoutes(operator: boolean): Pinned {
	const circuits: [string, PinnedCircuit][] = [[PROVED_CIRCUIT, PROVED_PINS]]
	if (!operator) circuits.push([DEPOSIT_CIRCUIT, DEPOSIT_PINS])
	return new Map(circuits.flatMap(([circuit, pins]) => FILES.map(([file, get]) => [pins[file], { circuit, get }] as const)))
}

const TYPES: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".wasm": "application/wasm",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".txt": "text/plain; charset=utf-8",
}

interface Reply {
	status: number
	type: string
	body: Uint8Array | string
	headers?: Readonly<Record<string, string>>
	/** A file or proving file: gzipped where the request accepts it, revalidated by its ETag. */
	file?: true
}

const text = (status: number, body: string): Reply => ({ status, type: TYPES[".txt"] as string, body })

function loadHeaders(outDir: string): SecurityHeaders {
	const file = join(outDir, HEADER_FILE)
	let text: string
	try {
		text = readFileSync(file, "utf8")
	} catch {
		throw new Error(`serve: ${file} is missing; serve only a build this app produced`)
	}
	try {
		return parseHeaderFile(text)
	} catch (err) {
		throw new Error(`serve: ${file}: ${err instanceof Error ? err.message : String(err)}`)
	}
}

/**
 * `PP_CIRCUITS_DIR`, refused unless it names an absolute directory. There is no default: an empty or
 * relative value resolves against the working directory, and so would serve whatever tree that is.
 */
function circuitsDir(value: string | undefined): string {
	if (!value || !isAbsolute(value))
		throw new Error(
			`serve: PP_CIRCUITS_DIR must be the absolute path of the pool's circuit builds, got ${JSON.stringify(value ?? null)}`,
		)
	let directory = false
	try {
		directory = statSync(value).isDirectory()
	} catch {}
	if (!directory) throw new Error(`serve: PP_CIRCUITS_DIR ${value} is not a directory`)
	return value
}

/** Verified on first use and kept: the files are read only when a proving file is asked for. */
let artifacts: ReturnType<typeof createArtifacts> | null = null
async function pinnedReply(cid: string, entry: { circuit: string; get: Getter }, circuits: string): Promise<Reply> {
	try {
		artifacts ??= createArtifacts({ kind: "dir", path: circuits })
		return { status: 200, type: "application/octet-stream", body: await artifacts[entry.get](entry.circuit), file: true }
	} catch (err) {
		console.error(`serve: ${cid}: ${err instanceof Error ? err.message : String(err)}`)
		return text(503, "proving files unavailable")
	}
}

/**
 * The file under `outDir` a path names, or `null`; `/` names `index.html` whatever the request accepts.
 * Nothing outside `outDir` is ever read.
 */
function distFile(outDir: string, pathname: string): string | null {
	let rel: string
	try {
		rel = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, "")
	} catch {
		return null
	}
	const path = resolve(outDir, rel === "" ? "index.html" : rel)
	const inside = relative(outDir, path)
	if (inside.startsWith("..") || isAbsolute(inside)) return null
	try {
		return statSync(path).isFile() ? path : null
	} catch {
		return null
	}
}

const fileReply = (path: string): Reply => ({
	status: 200,
	type: TYPES[extname(path)] ?? "application/octet-stream",
	body: readFileSync(path),
	file: true,
})

/** Already compressed, so gzip would only add to them. */
const PACKED: ReadonlySet<string> = new Set([".png", ".ico", ".woff", ".woff2"].map((e) => TYPES[e] as string))

const acceptsGzip = (req: IncomingMessage): boolean =>
	(req.headers["accept-encoding"] ?? "").split(",").some((part) => {
		const [coding, ...params] = part.split(";").map((p) => p.trim().toLowerCase())
		const q = params.find((p) => p.startsWith("q="))
		return coding === "gzip" && (q === undefined || Number(q.slice(2)) > 0)
	})

const gzipAsync = promisify(gzip)

/**
 * Each file's gzip form by the digest of its bytes, `null` where it is not smaller, made once however many requests
 * wait; a failed one is dropped, and the oldest past the bound.
 */
const gzipped = new Map<string, { form: Promise<Buffer | null>; bytes: number }>()
const GZIP_KEPT_BYTES = 256 * 1024 * 1024
function gzipOf(digest: string, body: Uint8Array): Promise<Buffer | null> {
	const kept = gzipped.get(digest)
	if (kept) return kept.form
	const entry = { form: gzipAsync(body).then((gz) => (gz.byteLength < body.byteLength ? gz : null)), bytes: 0 }
	gzipped.set(digest, entry)
	entry.form.then(
		(gz) => {
			entry.bytes = gz?.byteLength ?? 0
			let total = 0
			for (const e of gzipped.values()) total += e.bytes
			for (const [k, e] of gzipped) {
				if (total <= GZIP_KEPT_BYTES) break
				gzipped.delete(k)
				total -= e.bytes
			}
		},
		() => gzipped.get(digest) === entry && gzipped.delete(digest),
	)
	return entry.form
}

/**
 * Writes `r`. A file's weak ETag hashes its bytes with every header but Content-Encoding, one tag for both forms,
 * checked before anything is compressed; a changed policy changes it, so a stored copy never keeps an old one.
 */
async function send(req: IncomingMessage, res: ServerResponse, r: Reply, base: SecurityHeaders): Promise<void> {
	let body: Uint8Array = typeof r.body === "string" ? Buffer.from(r.body) : r.body
	const head: Record<string, string | number> = { ...base, ...r.headers, "Content-Type": r.type }
	if (r.file) {
		const digest = createHash("sha256").update(body).digest("base64url")
		Object.assign(head, { "Cache-Control": "no-cache", Vary: "Accept-Encoding" })
		const tag = `"${createHash("sha256").update(JSON.stringify(head)).update(digest).digest("base64url")}"`
		head.ETag = `W/${tag}`
		const match = req.headers["if-none-match"]?.split(",").some((t) => ["*", tag].includes(t.trim().replace(/^W\//, "")))
		if (match) return void res.writeHead(304, head).end()
		const gz = !PACKED.has(r.type) && acceptsGzip(req) ? await gzipOf(digest, body).catch(() => null) : null
		if (gz) {
			body = gz
			head["Content-Encoding"] = "gzip"
		}
	}
	res.writeHead(r.status, { ...head, "Content-Length": body.byteLength })
	res.end(req.method === "HEAD" ? undefined : body)
}

async function proxied(method: string | undefined, rawTarget: string, testnet: Testnet): Promise<Reply> {
	if (method !== "GET") return text(405, "method not allowed")
	const route = proxyRoute(rawTarget, testnet.proxy)
	if (route === null) return text(404, "not found")
	let r: Forwarded
	if (route.upstream === "bot" || testnet.ask === null) r = await forward(route.url, { capBytes: capOf(route) })
	// Their block range changes with every read, so no per-URL window could reuse an answer; the 501 hands note discovery to the chain, as the mock's does.
	else if (route.kind === "note-events") return text(501, "note events are read from the chain")
	else r = await testnet.ask(route.url, route.kind)
	if (r.ok) return { status: r.status, type: TYPES[".json"] as string, body: r.body, headers: { "Cache-Control": "no-store" } }
	console.error(`serve: ${route.upstream}: ${r.reason}`)
	return text(502, UPSTREAM_DOWN[route.upstream])
}

interface Testnet {
	readonly proxy: ProxyConfig
	/** The operator's ASP behind its limits; `null` for the own pool's mock. */
	readonly ask: ReturnType<typeof aspAllowance> | null
	/** The header set checked against the deployment file, so what is served is what was checked. */
	readonly headers: SecurityHeaders
	/** The exact Host values this server answers. */
	readonly hosts: ReadonlySet<string>
}

/** `req.headers.host` keeps the first of several Host headers; `rawHeaders` shows them all, so a second one is refused, never ignored. */
function hostOf(req: IncomingMessage): string | null {
	const values: string[] = []
	for (let i = 0; i < req.rawHeaders.length; i += 2)
		if (req.rawHeaders[i]?.toLowerCase() === "host") values.push(req.rawHeaders[i + 1] ?? "")
	return values.length === 1 ? (values[0] as string) : null
}

/** The reply a testnet server gives before the static routes, or `null` to go on to them. */
function testnetReply(req: IncomingMessage, testnet: Testnet): Promise<Reply> | Reply | null {
	const host = hostOf(req)
	if (host === null || !testnet.hosts.has(host)) return text(421, "misdirected request")
	const target = req.url ?? "/"
	if (!target.startsWith("/") || target.startsWith("//")) return text(400, "bad request target")
	// Before any URL parsing: `new URL` resolves `..` and `%2e`, which would turn a refused target into a route.
	return isProxyPath(target) ? proxied(req.method, target, testnet) : null
}

interface Served {
	readonly outDir: string
	/** `PP_CIRCUITS_DIR`. */
	readonly circuits: string
	readonly pinned: Pinned
	readonly testnet: Testnet | null
}

async function reply(req: IncomingMessage, { outDir, circuits, pinned, testnet }: Served): Promise<Reply> {
	const early = testnet ? testnetReply(req, testnet) : null
	if (early !== null) return early
	if (req.method !== "GET" && req.method !== "HEAD") return text(405, "method not allowed")
	const pathname = new URL(req.url ?? "/", "http://serve.invalid").pathname
	const pin = pinned.get(pathname.slice(1))
	if (pin) return pinnedReply(pathname.slice(1), pin, circuits)
	const file = distFile(outDir, pathname)
	if (file) return fileReply(file)
	if ((req.headers.accept ?? "").includes("text/html")) return fileReply(join(outDir, "index.html"))
	return text(404, "not found")
}

function rootUrl(proxy: ProxyConfig): string {
	const route = proxyRoute(`/asp/association-set/root?chainId=${proxy.chainId}&entrypoint=${proxy.entrypoint}`, proxy)
	if (route === null) throw new Error("serve: the deployment's ASP scope names no root route")
	return route.url
}

async function testnetFor(file: string | undefined, outDir: string, host: string, port: number): Promise<Testnet | null> {
	if (file === undefined) {
		if (existsSync(join(outDir, TARGET_FILE))) throw new Error(`serve: ${outDir} is a testnet build; serve it with --deployment <file>`)
		return null
	}
	if (host !== "127.0.0.1") throw new Error(`serve: --deployment binds 127.0.0.1 only, got --host ${host}`)
	const { proxy, headers } = await loadTestnetServing(resolve(file), outDir)
	bypassProxyForLoopback()
	const ask = proxy.operator ? aspAllowance((url) => forward(url, { capBytes: CAPS.asp }), rootUrl(proxy)) : null
	return { proxy, ask, headers, hosts: new Set([`localhost:${port}`, `127.0.0.1:${port}`]) }
}

/**
 * Registers `port` under a fresh run id and returns its release. A hard kill leaves the row until the
 * next `serve` on that port drops it, once this pid is gone and nothing listens there, or until it is
 * released by the printed run id.
 */
async function claim(port: number): Promise<() => Promise<void>> {
	const runId = `web-testnet-${process.pid}-${Date.now().toString(36)}`
	await claimRows(runId, { "web-testnet": port }, process.pid, { reapDeadHolder: true })
	console.log(`serve: claimed port ${port} as ${runId}`)
	return async () => {
		if (!(await releaseRows(runId))) throw new Error(`serve: the port registry stayed locked; release ${runId} as TESTNET.md shows`)
	}
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			outDir: { type: "string" },
			host: { type: "string" },
			port: { type: "string" },
			strictPort: { type: "boolean" },
			deployment: { type: "string" },
			claim: { type: "boolean" },
		},
	})
	const outDir = resolve(APP_ROOT, values.outDir ?? "dist")
	const host = values.host ?? "127.0.0.1"
	const port = Number(values.port)
	if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error("serve: --port takes a port number")
	if (values.claim && values.deployment === undefined) throw new Error("serve: --claim goes with --deployment")
	const circuits = circuitsDir(process.env.PP_CIRCUITS_DIR)
	const testnet = await testnetFor(values.deployment, outDir, host, port)
	const served: Served = { outDir, circuits, pinned: pinnedRoutes(testnet?.proxy.operator === true), testnet }
	const headers = testnet?.headers ?? loadHeaders(outDir)
	const release = values.claim ? await claim(port) : async () => {}
	const stop = (code: number) =>
		void release().then(
			() => process.exit(code),
			(err: unknown) => {
				console.error(err instanceof Error ? err.message : String(err))
				process.exit(1)
			},
		)
	if (values.claim) for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop(0))
	const server = createServer((req, res) => {
		void reply(req, served)
			.catch((): Reply => text(500, "internal error"))
			.then((r) => send(req, res, r, headers))
	})
	// Bun's node:http runs this timer while a response is still being written, so a client that stops reading for longer is
	// cut mid-file; five minutes still drops a dead one.
	server.keepAliveTimeout = 300_000
	server.once("error", (err) => {
		console.error(`serve: ${host}:${port}: ${err.message}`)
		stop(1)
	})
	server.listen(port, host, () => console.log(`serving ${outDir} at http://${host}:${port}`))
}

main().catch((err: unknown) => {
	console.error(err instanceof Error ? err.message : String(err))
	process.exit(1)
})
