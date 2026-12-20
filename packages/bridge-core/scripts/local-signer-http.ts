/**
 * An HTTP front to the local host's enclave, for one web page on this machine. `POST /rpc` carries the JSON payload a
 * host frame carries, without its length prefix, and is answered as the host answers that frame: the same refusals,
 * caps, deadline and bound, then the enclave's answer. An answer, the enclave's or the host's refusal, is a 200 whose
 * body is that frame's JSON payload; a 4xx carries none. Local chains only, like the host it stands beside.
 *
 * Only that page reaches it. It binds 127.0.0.1; it answers only a Host naming 127.0.0.1 or localhost at its port, so
 * a name rebound to loopback reaches nothing; and it answers a POST only from the one configured Origin with a JSON
 * content type, which a browser sends only after a preflight that the front grants that Origin alone, never with
 * credentials. Each check is made before any body is read and refused with a 4xx, with nothing forwarded.
 */
import * as http from "node:http"
import * as net from "node:net"
import { loopbackOrigin } from "../src/stack-manifest"
import { type ArchiveGuard, answerOf, DEADLINE_MS, frame, type Live, MAX_CONNECTIONS, MAX_FRAME_BYTES, refusalFrame } from "./local-signer"

/** The port to bind on 127.0.0.1, 0 for one the OS picks, and the one page origin the front answers. */
export type HttpFrontOptions = { port: number; origin: string }

/** The front's own origin, `http://127.0.0.1:<port>`, and its teardown. */
export type HttpFront = { url: string; close: () => Promise<void> }

const PATH = "/rpc"
/** How long a browser may reuse a granted preflight; every POST is checked on its own regardless. */
const PREFLIGHT_MAX_AGE_S = 60

/** `origin` if it is a loopback page origin (`loopbackOrigin`). */
function pageOrigin(origin: string): string {
	if (loopbackOrigin(origin) === undefined)
		throw new Error(`the HTTP front answers one http://localhost:<port> or http://127.0.0.1:<port> origin, not ${origin}`)
	return origin
}

/** Every value `req` carries for the header `name` (`name` in lower case), in order. */
const valuesOf = (req: http.IncomingMessage, name: string): string[] =>
	req.rawHeaders.filter((_, i) => i % 2 === 1 && req.rawHeaders[i - 1]!.toLowerCase() === name)

/** The value of the header `name` when `req` carries it exactly once. */
function single(req: http.IncomingMessage, name: string): string | undefined {
	const values = valuesOf(req, name)
	return values.length === 1 ? values[0] : undefined
}

/**
 * Whether `req` asks to POST JSON from `origin`, and nothing more. A repeated `Access-Control-Request-Headers` is
 * refused as hardening: no browser repeats it, and reading only one of two would grant what the other asks.
 */
function grantsPreflight(req: http.IncomingMessage, origin: string): boolean {
	const asked = valuesOf(req, "access-control-request-headers")
	return (
		single(req, "origin") === origin &&
		single(req, "access-control-request-method") === "POST" &&
		asked.length <= 1 &&
		(asked[0] ?? "content-type").split(",").every((h) => h.trim().toLowerCase() === "content-type")
	)
}

/** What `req` is, read from its head alone: a preflight or a POST the front admits, or the status that refuses it. */
function route(req: http.IncomingMessage, origin: string, hosts: readonly string[]): "preflight" | "post" | number {
	if (!hosts.includes(single(req, "host") ?? "")) return 403
	if (req.url !== PATH) return 404
	if (req.method === "OPTIONS") return grantsPreflight(req, origin) ? "preflight" : 403
	if (req.method !== "POST") return 405
	if (single(req, "origin") !== origin) return 403
	const type = single(req, "content-type")?.split(";")[0]?.trim().toLowerCase()
	return type === "application/json" ? "post" : 415
}

const cors = (origin: string) => ({ "Access-Control-Allow-Origin": origin, Vary: "Origin" })
const json = (origin: string) => ({ ...cors(origin), "Content-Type": "application/json" })

/**
 * Answers `req` and ends its connection. What is left of a body it did not read is drained without being held: closing
 * on unread bytes resets the connection, which can lose the answer.
 */
function reply(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	status: number,
	headers: http.OutgoingHttpHeaders = {},
	body?: Buffer,
): void {
	if (req.socket.destroyed) return
	const length = status === 204 ? {} : { "Content-Length": body?.length ?? 0 }
	res.writeHead(status, { ...headers, ...length, "Cache-Control": "no-store", Connection: "close" })
	res.end(body, () => req.socket.end())
	req.resume()
}

/** `req`'s body; `TOO_LARGE` once it declares or sends more than the enclave's frame cap, `undefined` if it ends early. */
function bodyOf(req: http.IncomingMessage): Promise<Buffer | "TOO_LARGE" | undefined> {
	if (Number(req.headers["content-length"] ?? 0) > MAX_FRAME_BYTES) return Promise.resolve("TOO_LARGE")
	return new Promise((resolve) => {
		const chunks: Buffer[] = []
		let held = 0
		const done = (body?: Buffer | "TOO_LARGE") => {
			req.off("data", take).off("end", ended).off("close", closed)
			resolve(body)
		}
		function take(chunk: Buffer) {
			held += chunk.length
			if (held > MAX_FRAME_BYTES) return done("TOO_LARGE")
			chunks.push(chunk)
		}
		const ended = () => done(Buffer.concat(chunks))
		const closed = () => done()
		req.on("error", () => {})
			.on("data", take)
			.once("end", ended)
			.once("close", closed)
	})
}

/** What one request needs from its front; `open` counts the requests holding a slot. */
type Front = { g: ArchiveGuard; enclavePort: number; origin: string; hosts: string[]; live: Live; open: number }

/** Reads an admitted POST's body and answers it: refused here, or by the enclave unless the front is closing. */
async function post(req: http.IncomingMessage, res: http.ServerResponse, f: Front): Promise<void> {
	const body = await bodyOf(req)
	if (body === undefined) return
	if (body === "TOO_LARGE") return reply(req, res, 413, cors(f.origin))
	const answered = await answerOf(f.g, f.enclavePort, frame(body), f.live)
	if (answered) reply(req, res, 200, json(f.origin), answered.subarray(4))
}

/**
 * Answers an admitted POST. It keeps one of the host's number of slots until its connection has closed and it has been
 * answered; one past them is answered `BUSY` before its body is read.
 */
function admit(req: http.IncomingMessage, res: http.ServerResponse, f: Front): void {
	if (f.open >= MAX_CONNECTIONS) {
		reply(req, res, 200, json(f.origin), refusalFrame("BUSY").subarray(4))
		return
	}
	f.open++
	let holds = 2
	const free = () => {
		if (--holds === 0) f.open--
	}
	req.socket.once("close", free)
	void post(req, res, f)
		.catch(() => req.socket.destroy())
		.finally(free)
}

const PREFLIGHT = { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "content-type" }

function serve(req: http.IncomingMessage, res: http.ServerResponse, f: Front): void {
	const routed = route(req, f.origin, f.hosts)
	if (routed === "post") admit(req, res, f)
	else if (routed === "preflight")
		reply(req, res, 204, { ...cors(f.origin), ...PREFLIGHT, "Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE_S) })
	else reply(req, res, routed, routed === 405 ? { Allow: "POST, OPTIONS" } : {})
}

/**
 * Starts the front on 127.0.0.1 at `o.port` for the page at `o.origin`, in front of the enclave on loopback
 * `enclavePort`, its settle requests checked against `g`. Every connection ends `DEADLINE_MS` after it opens and carries
 * one request. `close` stops accepting, ends every open connection and forward, starts no forward after, and resolves
 * once the server has closed; every call returns that one promise.
 * @throws Error before anything binds when `o.origin` is not `http://localhost:<port>` or `http://127.0.0.1:<port>`
 * exactly, or `o.port` is not an integer in 0..65535; or when the bind fails
 */
export async function startHttpFront(g: ArchiveGuard, enclavePort: number, o: HttpFrontOptions): Promise<HttpFront> {
	const origin = pageOrigin(o.origin)
	if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65_535)
		throw new Error(`the HTTP front's port must be an integer in 0..65535, not ${o.port}`)
	const live: Live = { sockets: new Set(), closing: false }
	const f: Front = { g, enclavePort, origin, hosts: [], live, open: 0 }
	// Never listens: it parses the connections the server below accepts, so the front owns each socket from its start.
	const parser = http.createServer((req, res) => serve(req, res, f))
	parser.on("clientError", (_, socket) => socket.destroy())
	const server = net.createServer((socket) => {
		socket.on("error", () => socket.destroy())
		live.sockets.add(socket)
		const deadline = setTimeout(() => socket.destroy(), DEADLINE_MS)
		socket.once("close", () => {
			clearTimeout(deadline)
			live.sockets.delete(socket)
		})
		parser.emit("connection", socket)
	})
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen({ host: "127.0.0.1", port: o.port }, resolve))
	const { port } = server.address() as net.AddressInfo
	f.hosts = [`127.0.0.1:${port}`, `localhost:${port}`]
	let closed: Promise<void> | undefined
	const close = () => {
		closed ??= new Promise<void>((resolve) => {
			live.closing = true
			server.close(() => resolve())
			for (const socket of live.sockets) socket.destroy()
		})
		return closed
	}
	return { url: `http://127.0.0.1:${port}`, close }
}
