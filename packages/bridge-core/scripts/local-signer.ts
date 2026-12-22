/**
 * The local host in front of an enclave child process. It forwards each framed request unchanged, but answers a settle
 * request itself, before the enclave sees it, unless the portal would take its archive and the deployment's registry
 * set holds its registry: a settle the portal would refuse spends no signature. Local chains only: the enclave it
 * starts attests with a stand-in no verifier accepts, and its local port serves this host and binds loopback. Its HTTP
 * front (`local-signer-http.ts`) answers the same requests for one page on this machine.
 */
import * as net from "node:net"
import { fileURLToPath } from "node:url"
import type { RowRef } from "@pp/run-isolation/ports"
import { killGroup, own, spawnWatched } from "@pp/run-isolation/process"
import type { SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { SettleRequestV2Schema } from "@pp/tee-policy/requests"
import type { Address, Hex } from "viem"
import { type ExitReader, ROLLUP_READS, viewAt } from "../src/client/exits-chain"
import type { HttpFront, HttpFrontOptions } from "./local-signer-http"

/**
 * The enclave's own limits, held here too so the host buffers, parses and answers no more than the enclave would; a
 * test holds the host's refusals to the enclave's response size.
 */
export const MAX_FRAME_BYTES = 9 * 1024 * 1024
const SETTLE_REQUEST_MAX_BYTES = 128 * 1024
const RESPONSE_FLOOR_BYTES = 512
export const MAX_CONNECTIONS = 64
/** Every connection to the host, and every forward to the enclave, ends this long after it opens. */
export const DEADLINE_MS = 30_000

/** The enclave entry with the stand-in attestation; the image deletes it, so only a local host can start it. */
const MOCK_ENCLAVE = fileURLToPath(new URL("../../tee-enclave/src/testing/mock-enclave.ts", import.meta.url))

/** Why the host answers a request itself; the client may retry each one later. */
export type HostRefusal = "ARCHIVE_UNPROVEN" | "BUSY" | "REGISTRY_REFUSED" | "REQUEST_MALFORMED" | "UNAVAILABLE"

/** What the host checks a settle against: the L1 it reads, the rollup the portal pays from, and the registries it serves. */
export type ArchiveGuard = { reader: Pick<ExitReader, "request">; rollup: Address; teeRegistries: readonly Address[] }

type SettleArchive = Pick<SettleRequestV2, "checkpointNumber" | "archiveRoot" | "core">

const proven = (g: ArchiveGuard, at: { number: bigint; hash: Hex }) =>
	viewAt(g, at, g.rollup, ROLLUP_READS, "getProvenCheckpointNumber") as Promise<bigint>
const archiveAt = (g: ArchiveGuard, at: { number: bigint; hash: Hex }, n: bigint) =>
	viewAt(g, at, g.rollup, ROLLUP_READS, "archiveAt", [n]) as Promise<Hex>

/**
 * The portal's `_provenArchive` for `req`'s checkpoint, read at L1's finalized block, then `req`'s root against it, and
 * `req`'s registry against the set: `undefined` admits it. A failed read refuses.
 */
export async function guardSettle(g: ArchiveGuard, req: SettleArchive): Promise<HostRefusal | undefined> {
	const registry = req.core.teeRegistry.toLowerCase()
	if (!g.teeRegistries.some((r) => r.toLowerCase() === registry)) return "REGISTRY_REFUSED"
	if (req.checkpointNumber === 0n) return "ARCHIVE_UNPROVEN"
	try {
		const block = await g.reader.request({ method: "eth_getBlockByNumber", params: ["finalized", false] })
		if (!block?.hash || !block.number) return "UNAVAILABLE"
		const at = { number: BigInt(block.number), hash: block.hash }
		if (req.checkpointNumber > (await proven(g, at))) return "ARCHIVE_UNPROVEN"
		const root = BigInt(await archiveAt(g, at, req.checkpointNumber))
		return root === 0n || root !== BigInt(req.archiveRoot) ? "ARCHIVE_UNPROVEN" : undefined
	} catch {
		return "UNAVAILABLE"
	}
}

export const frame = (payload: Buffer): Buffer => {
	const out = Buffer.alloc(4 + payload.length)
	out.writeUInt32BE(payload.length, 0)
	payload.copy(out, 4)
	return out
}

export const refusalFrame = (code: HostRefusal) =>
	frame(Buffer.from(JSON.stringify({ ok: false, error: code }).padEnd(RESPONSE_FLOOR_BYTES, " ")))

/** `socket`'s first frame, header included; `undefined` if it ends or closes first, or declares more than the cap. */
function firstFrame(socket: net.Socket): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		let chunks: Buffer[] = []
		let held = 0
		let length: number | undefined
		const done = (framed?: Buffer) => {
			socket.off("data", take).off("end", ended).off("close", ended)
			resolve(framed)
		}
		const ended = () => done()
		function take(chunk: Buffer) {
			chunks.push(chunk)
			held += chunk.length
			if (length === undefined && held >= 4) {
				chunks = [Buffer.concat(chunks)]
				length = chunks[0]!.readUInt32BE(0)
				if (length > MAX_FRAME_BYTES) return done()
			}
			if (length !== undefined && held >= 4 + length) done(Buffer.concat(chunks).subarray(0, 4 + length))
		}
		socket.on("data", take).once("end", ended).once("close", ended)
	})
}

/**
 * The enclave's response to `framed`, or `UNAVAILABLE` when it cannot be reached or does not answer in time. The
 * connection stays in `sockets` while it is open, so the host's close ends it.
 */
async function forward(enclavePort: number, framed: Buffer, sockets: Set<net.Socket>): Promise<Buffer> {
	const enclave = net.connect(enclavePort, "127.0.0.1", () => enclave.write(framed))
	sockets.add(enclave)
	enclave.on("error", () => enclave.destroy()).once("close", () => sockets.delete(enclave))
	const deadline = setTimeout(() => enclave.destroy(), DEADLINE_MS)
	const response = await firstFrame(enclave)
	clearTimeout(deadline)
	enclave.destroy()
	return response ?? refusalFrame("UNAVAILABLE")
}

/** The host's own refusal of `payload`, read as the enclave reads it, or `undefined` to forward it. */
async function refusalOf(g: ArchiveGuard, payload: Buffer): Promise<HostRefusal | undefined> {
	let body: { method?: unknown; params?: unknown } | null
	try {
		body = JSON.parse(payload.toString("utf8"))
	} catch {
		return undefined
	}
	if (body?.method !== "cosignSettle") return undefined
	if (payload.length > SETTLE_REQUEST_MAX_BYTES) return "REQUEST_MALFORMED"
	try {
		const parsed = await SettleRequestV2Schema.safeParseAsync(body.params)
		return parsed.success ? guardSettle(g, parsed.data) : "REQUEST_MALFORMED"
	} catch {
		// A bound inside the schema throws instead of failing the parse.
		return "REQUEST_MALFORMED"
	}
}

/** What a front's close reaches: every open socket, the enclave's included, and whether a forward may start. */
export type Live = { sockets: Set<net.Socket>; closing: boolean }

/**
 * The framed answer to the request frame `framed`: the host's own refusal, else the enclave's response; `undefined`
 * when the front is closing, since no forward may start then.
 */
export async function answerOf(g: ArchiveGuard, enclavePort: number, framed: Buffer, live: Live): Promise<Buffer | undefined> {
	const refused = await refusalOf(g, framed.subarray(4))
	if (refused) return refusalFrame(refused)
	return live.closing ? undefined : forward(enclavePort, framed, live.sockets)
}

/** Answers `socket`'s one request: refused here, or by the enclave unless the host is closing. */
async function answer(g: ArchiveGuard, enclavePort: number, socket: net.Socket, live: Live): Promise<void> {
	const framed = await firstFrame(socket)
	if (!framed) return void socket.end(refusalFrame("REQUEST_MALFORMED"))
	const answered = await answerOf(g, enclavePort, framed, live)
	if (answered) socket.end(answered)
}

export type Host = { server: net.Server; close: () => Promise<void> }

/**
 * What the host binds for `listen`: its host and port alone, once the host is a loopback address; never every
 * interface, a name to resolve or a path. No other field of `listen` reaches the bind.
 * @throws Error naming what it would have bound
 */
function loopbackListen(listen: net.ListenOptions): { host: string; port: number | undefined } {
	const { host, path, port } = listen
	const loopback = host !== undefined && ((net.isIPv4(host) && host.startsWith("127.")) || host === "::1")
	if (!loopback || path !== undefined) throw new Error(`the host binds a loopback address only, not ${path ?? host ?? "every interface"}`)
	return { host, port }
}

/**
 * A framed server on `listen` that answers each connection's one request. A connection keeps one of the enclave's
 * number of slots until it has closed and been answered; one past them is answered `BUSY`. `close` stops accepting,
 * ends every open connection and forward, starts no forward after, and resolves once the server has closed; every
 * call returns that one promise.
 * @throws Error before anything binds when `listen` names no loopback address (127.0.0.0/8 or ::1), or names a path
 */
export function startHost(g: ArchiveGuard, enclavePort: number, listen: net.ListenOptions): Host {
	const at = loopbackListen(listen)
	const live: Live = { sockets: new Set(), closing: false }
	let open = 0
	const server = net.createServer((socket) => {
		socket.on("error", () => socket.destroy())
		if (open >= MAX_CONNECTIONS) return void socket.end(refusalFrame("BUSY"), () => socket.destroy())
		open++
		live.sockets.add(socket)
		let holds = 2
		const free = () => {
			if (--holds === 0) open--
		}
		const deadline = setTimeout(() => socket.destroy(), DEADLINE_MS)
		socket.once("close", () => {
			clearTimeout(deadline)
			live.sockets.delete(socket)
			free()
		})
		void answer(g, enclavePort, socket, live)
			.catch(() => socket.destroy())
			.finally(free)
	})
	server.listen(at)
	let closed: Promise<void> | undefined
	const close = () => {
		closed ??= new Promise<void>((resolve) => {
			live.closing = true
			server.close(() => resolve())
			for (const socket of live.sockets) socket.destroy()
		})
		return closed
	}
	return { server, close }
}

/** The enclave process's group id, and the host's port and teardown. */
export type LocalSigner = { port: number; pid: number; close: () => Promise<void> }

/** The port a just-started enclave names in its listening line; the stream keeps draining afterwards, unread. */
export function listeningPort(output: NodeJS.ReadableStream): Promise<number> {
	return new Promise((resolve, reject) => {
		let seen = ""
		const take = (chunk: Buffer) => {
			seen += chunk.toString("utf8")
			const at = /listening on 127\.0\.0\.1:(\d+)\r?\n/.exec(seen)
			if (!at) return
			output.off("data", take)
			output.resume()
			resolve(Number(at[1]))
		}
		output.on("data", take)
		output.once("end", () => reject(new Error("the enclave stopped before it listened")))
	})
}

/**
 * Starts the stand-in enclave as a watched child group, so it ends with this process however that dies, on a port the
 * OS picks, and the host in front of it on `listen`; with `http`, also the HTTP front in front of the same enclave, whose
 * origin is `httpUrl`. `signatureLimit` caps what its key signs, less the enclave's downward jitter of up to a tenth
 * (none below 10); the first signature past the cap is refused and ends the enclave. `release` names the port registry
 * rows that group frees once it has stopped after this process died, SIGKILL included. `close` stops the fronts, then
 * ends that group and waits for it; every call returns that one promise.
 * @throws Error when the enclave or a front fails to start, a refused `listen` and a refused `http` origin or port
 * included; nothing it started is left running
 */
export async function startLocalSigner(
	g: ArchiveGuard,
	listen: net.ListenOptions,
	o: { signatureLimit?: number; http?: HttpFrontOptions; release?: RowRef[] } = {},
): Promise<LocalSigner & { httpUrl?: string }> {
	const limit = o.signatureLimit === undefined ? {} : { PP_TEE_MOCK_SIGNATURE_LIMIT: String(o.signatureLimit) }
	const env = { PATH: process.env.PATH, HOME: process.env.HOME, OXIDE_TEE_LISTEN_PORT: "0", ...limit }
	// Bun would otherwise read a .env in the working directory into the enclave's environment.
	const args = ["--no-env-file", MOCK_ENCLAVE]
	const enclave = own(spawnWatched(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"], env }, { release: o.release ?? [] }))
	const stop = () => killGroup(enclave, 2_000)
	const fronts: { close: () => Promise<void> }[] = []
	let host: Host
	let front: HttpFront | undefined
	try {
		const stopped = enclave.exited.then(() => Promise.reject(new Error(`the enclave stopped: ${enclave.exitReason()}`)))
		const enclavePort = await Promise.race([listeningPort(enclave.child.stdout!), stopped])
		host = startHost(g, enclavePort, listen)
		fronts.push(host)
		await new Promise<void>((resolve, reject) => host.server.once("listening", resolve).once("error", reject))
		// Loaded on demand: the front imports this module, so a static import would make the two a cycle.
		if (o.http) front = await (await import("./local-signer-http")).startHttpFront(g, enclavePort, o.http)
		if (front) fronts.push(front)
	} catch (err) {
		await Promise.all(fronts.map((f) => f.close()))
		await stop()
		throw err
	}
	let closed: Promise<void> | undefined
	const close = () => {
		closed ??= Promise.all(fronts.map((f) => f.close())).then(async () => void (await stop()))
		return closed
	}
	const port = (host.server.address() as net.AddressInfo).port
	return { port, pid: enclave.child.pid!, close, ...(front && { httpUrl: front.url }) }
}
