// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/rpc.ts.
// Changed: file name, imports and formatting; the session answers getAttestation, plaintext or sealed, cosignSettle,
// plaintext only, and signValidity, sealed only, each signing method through one policy signer, and refuses any other
// method; a sealed response is padded to its own floor; LocalTeeSigner, PortalLink, PortalDomain, the
// disclosed-domain checks and ANCHOR_HEADER are gone; params are parsed against the method table, once the frame is
// within the method's size cap, a frame past the plaintext cap is parsed only if it is shaped as a sealed envelope, a
// smaller one only if its structure is within the plaintext cap, and a sealed request past the sealed cap is refused
// before it is decoded; the server bounds its open connections and in-flight requests, stops reading a connection once
// its frame is read, closes it once its answer is flushed and closes each connection by a deadline; errors reach the
// wire as codes only, and stderr as a stage and a class name; the server, and each worker through the same budget,
// collects its heap after every so many bytes of requests and answers.

import {
	RPC_METHODS,
	type RpcMethod,
	RpcError,
	SEALED_RESPONSE_FLOOR_BYTES,
	decodeRequest,
	encodeEncryptedResponse,
	encodeErrorResponse,
	encodeOkResponse,
	errorCode,
	parseParams,
} from "./codec"
import type { PolicySigner } from "@pp/tee-policy/policy-signer"
import { openRequest } from "./encryption"
import { FrameReader, frame } from "./framing"

import * as net from "node:net"

import type { WorkerKeyMaterial } from "./worker-data"

export interface EnclaveDispatcher {
	handle(method: RpcMethod, params: unknown): Promise<unknown>
	isPlaintextAllowed(method: RpcMethod): boolean
	isSealedAllowed(method: RpcMethod): boolean
	openEncryptedPayload(payload: Buffer): Promise<{
		innerPlaintext: Buffer
		sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>
	}>
}

/** Methods whose inputs and answers are public, so clients call them without encryption. */
const PLAINTEXT_METHODS: ReadonlySet<RpcMethod> = new Set(["getAttestation", "cosignSettle"])
/** Methods a sealed request may carry. A validity request holds the user's notes and keys, so it travels sealed only. */
const SEALED_METHODS: ReadonlySet<RpcMethod> = new Set(["getAttestation", "signValidity"])

const largestCap = (methods: ReadonlySet<RpcMethod>) => Math.max(...[...methods].map((m) => RPC_METHODS[m].maxBytes))
/**
 * A frame past this can only be a sealed envelope; any other is refused `REQUEST_MALFORMED` before its method is read,
 * an unsealed `signValidity` included.
 */
const PLAINTEXT_REQUEST_MAX_BYTES = largestCap(PLAINTEXT_METHODS)
/** A sealed request past this is refused before it is decoded. */
const SEALED_REQUEST_MAX_BYTES = largestCap(SEALED_METHODS)

// `JSON.parse` holds a text of tiny values (`[{},{},…]`, `[[[…]]]`) at up to about 40 times its size, measured on Bun
// 1.4.2, against about 7 times for a request of field strings. Counting the bytes that open or separate values bounds
// what a parse can hold before it runs.
/** A sealed envelope has four of them; a text with this few parses to a handful of values. */
const ENVELOPE_STRUCTURE_MAX = 8
/** The largest request a wallet writes has 104,201; this admits more than twice that. */
export const SEALED_REQUEST_STRUCTURE_MAX = 262_144
/**
 * For a frame within the plaintext cap. The largest settle request the schema takes (`largestSettleRequest` in
 * `@pp/tee-policy`, serialized as a wallet sends it, which cosign-settle.test.ts checks against this) has 1,574; this
 * admits more than twice that.
 */
export const PLAINTEXT_STRUCTURE_MAX = 4096

/** Whether `frame` holds at most `max` of the bytes that open a JSON value or separate two. */
function structuralAtMost(frame: Buffer, max: number): boolean {
	let n = 0
	for (const byte of [0x7b, 0x5b, 0x2c, 0x3a]) {
		for (let i = frame.indexOf(byte); i !== -1; i = frame.indexOf(byte, i + 1)) {
			if (++n > max) return false
		}
	}
	return true
}

/** Per-worker dispatcher over the shared enclave key material; every signature comes through `signer`. */
export class EnclaveSession implements EnclaveDispatcher {
	constructor(
		private readonly material: WorkerKeyMaterial,
		private readonly signer: PolicySigner,
	) {}

	isPlaintextAllowed(method: RpcMethod): boolean {
		return PLAINTEXT_METHODS.has(method)
	}

	isSealedAllowed(method: RpcMethod): boolean {
		return SEALED_METHODS.has(method)
	}

	openEncryptedPayload(payload: Buffer): Promise<{
		innerPlaintext: Buffer
		sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>
	}> {
		return openRequest(this.material.encryptionKeypair, payload)
	}

	async handle(method: RpcMethod, rawParams: unknown): Promise<unknown> {
		if (method === "getAttestation") {
			await parseParams(method, rawParams)
			return this.material.attestation
		}
		if (method === "cosignSettle") return this.signer.cosignSettle(await parseParams(method, rawParams))
		if (method === "signValidity") return this.signer.signValidity(await parseParams(method, rawParams))
		// Unreachable while every table method has a branch; refuses rather than falls through if the table grows.
		method satisfies never
		throw new RpcError("METHOD_REFUSED")
	}
}

/** Turns one request frame into a response JSON string. Never throws. */
export type FrameHandler = (payload: Buffer) => Promise<string>

/** How many connections may be open at once, and how long after it opens one is closed, answered or not. */
export type ServerLimits = { maxConnections: number; deadlineMs: number }

/**
 * A connection keeps its slot until it has closed and its answer is written, so these bound the enclave's open
 * sockets, buffered frames and in-flight requests together.
 */
export const SERVER_LIMITS: ServerLimits = { maxConnections: 64, deadlineMs: 30_000 }

const BUSY_FRAME = frame(encodeErrorResponse(new RpcError("BUSY")))

/**
 * Bytes of requests and answers a thread counts between two collections of its heap: about one largest sealed request,
 * a 6.5 MiB validity request sealed into an 8.7 MiB frame, so smaller requests share a collection. A collection took
 * 6 to 10 ms on the main thread and 18 to 22 ms on a worker on average, 25 to 27 and 50 to 59 ms under CPU contention,
 * and single ones up to 90 and 139 ms.
 */
export const COLLECT_EVERY_BYTES = 8 * 1024 * 1024

/**
 * A synchronous full collection of this thread's heap. JavaScriptCore caps no heap (Bun ignores a worker's
 * `resourceLimits`), so without it a finished request's frames and parse stay until the collector runs, which CPU
 * contention can put off for several requests.
 */
export const collectGarbage = (): void => (globalThis as unknown as { Bun: { gc(sync: boolean): void } }).Bun.gc(true)

/**
 * Returns a counter of bytes that calls `collect` once whenever the count reaches `COLLECT_EVERY_BYTES`, keeping only the
 * remainder past the last whole multiple: one collection reclaims what any number of them allocated. Counting bytes, not
 * waiting for idleness, collects however a thread's requests overlap and however they end: between two collections a
 * thread's garbage is what was live at the first, plus what the requests counted since allocated (under
 * `COLLECT_EVERY_BYTES`, and the one that crossed it), plus what requests still open allocated.
 */
export function collectionBudget(collect: () => void = collectGarbage): (bytes: number) => void {
	let since = 0
	return (bytes) => {
		since += bytes
		if (since < COLLECT_EVERY_BYTES) return
		since %= COLLECT_EVERY_BYTES
		collect()
	}
}

/**
 * Bind a framed-RPC server to a socket. Every connection carries one request frame, gets one
 * response frame, then closes — matches the round-trip pattern the client transport expects.
 * A connection past `limits.maxConnections` is answered `BUSY` and closed. `collect` runs through one
 * `collectionBudget` over every byte the connections receive, of frames answered or closed early alike, and every
 * byte of the answers they are sent.
 */
export function startRpcServer(
	handleRequest: FrameHandler,
	listen: net.ListenOptions,
	onError?: (err: unknown) => void,
	limits: ServerLimits = SERVER_LIMITS,
	collect?: () => void,
): net.Server {
	let open = 0
	const taken = collectionBudget(collect)
	const server = net.createServer((socket) => {
		// Before anything is written: an error event with no listener would end the process.
		socket.on("error", (err) => onError?.(err))
		if (open >= limits.maxConnections) {
			taken(BUSY_FRAME.length)
			socket.end(BUSY_FRAME, () => socket.destroy())
			return
		}
		open++
		let holds = 2
		const free = () => {
			if (--holds === 0) open--
		}
		const deadline = setTimeout(() => socket.destroy(), limits.deadlineMs)
		socket.once("close", () => {
			clearTimeout(deadline)
			free()
		})
		serveOne(socket, handleRequest, free, taken)
	})
	server.listen(listen)
	return server
}

/** Reads `socket`'s one frame and answers it; `answered` runs once, when the answer is written or can never be. */
function serveOne(socket: net.Socket, handleRequest: FrameHandler, answered: () => void, taken: (bytes: number) => void): void {
	const reader = new FrameReader()
	let handled = false
	socket.once("close", () => {
		if (!handled) answered()
	})
	socket.on("data", (chunk: Buffer) => {
		taken(chunk.length)
		if (handled) return
		let frames: Buffer[]
		try {
			frames = reader.push(chunk)
		} catch {
			handled = true
			socket.pause()
			sendErrorAndClose(socket, new RpcError("REQUEST_MALFORMED"), taken)
			answered()
			return
		}
		if (frames.length === 0) return
		handled = true
		// Nothing past the frame is read; the connection closes once its answer is flushed.
		socket.pause()
		respond(socket, handleRequest, frames[0]!, taken)
			.catch((err) => {
				logEnclaveError("respond", err)
				socket.destroy()
			})
			.finally(answered)
	})
}

async function respond(socket: net.Socket, handleRequest: FrameHandler, payload: Buffer, taken: (bytes: number) => void): Promise<void> {
	let response: string
	try {
		response = await handleRequest(payload)
	} catch (err) {
		logEnclaveError("handle", err)
		response = encodeErrorResponse(err)
	}
	// A response that overflows the frame cap (e.g. an amplified error message) must not crash the enclave.
	let framed: Buffer
	try {
		framed = frame(response)
	} catch (err) {
		logEnclaveError("frame", err)
		framed = frame(encodeErrorResponse(new RpcError("UNAVAILABLE")))
	}
	taken(framed.length)
	socket.end(framed, () => socket.destroy())
}

/** Dispatch one request frame against a session and encode the response. Never throws. */
export async function processFrame(dispatcher: EnclaveDispatcher, payload: Buffer): Promise<string> {
	try {
		return await dispatchFrame(dispatcher, payload)
	} catch (err) {
		logEnclaveError("outer", err)
		return encodeErrorResponse(err)
	}
}

/** Refuses a request larger than its method's cap, before its params are parsed. */
function withinCap(method: RpcMethod, bytes: number): void {
	if (bytes > RPC_METHODS[method].maxBytes) throw new RpcError("REQUEST_MALFORMED")
}

async function dispatchFrame(dispatcher: EnclaveDispatcher, payload: Buffer): Promise<string> {
	const structureMax = payload.length > PLAINTEXT_REQUEST_MAX_BYTES ? ENVELOPE_STRUCTURE_MAX : PLAINTEXT_STRUCTURE_MAX
	if (!structuralAtMost(payload, structureMax)) throw new RpcError("REQUEST_MALFORMED")
	const req = await decodeRequest(payload.toString("utf8"))
	if (req.kind === "plaintext") {
		if (!dispatcher.isPlaintextAllowed(req.method)) throw new RpcError("METHOD_REFUSED")
		withinCap(req.method, payload.length)
		const result = await dispatcher.handle(req.method, req.params)
		return encodeOkResponse(result)
	}
	// Only what is used after an await is kept across it, so the frame and the plaintext go once they are read.
	const { innerPlaintext, sealResponse } = await dispatcher.openEncryptedPayload(req.payload).catch(() => {
		throw new RpcError("REQUEST_MALFORMED")
	})
	const innerResponseJson = await dispatchInner(dispatcher, innerPlaintext)
	return encodeEncryptedResponse(await sealResponse(Buffer.from(innerResponseJson, "utf8")))
}

async function dispatchInner(dispatcher: EnclaveDispatcher, innerPlaintext: Buffer): Promise<string> {
	try {
		if (innerPlaintext.length > SEALED_REQUEST_MAX_BYTES || !structuralAtMost(innerPlaintext, SEALED_REQUEST_STRUCTURE_MAX)) {
			throw new RpcError("REQUEST_MALFORMED")
		}
		const inner = await decodeRequest(innerPlaintext.toString("utf8"))
		if (inner.kind !== "plaintext" || !dispatcher.isSealedAllowed(inner.method)) throw new RpcError("METHOD_REFUSED")
		withinCap(inner.method, innerPlaintext.length)
		const result = await dispatcher.handle(inner.method, inner.params)
		return encodeOkResponse(result, SEALED_RESPONSE_FLOOR_BYTES)
	} catch (err) {
		logEnclaveError("inner", err)
		return encodeErrorResponse(err, SEALED_RESPONSE_FLOOR_BYTES)
	}
}

function sendErrorAndClose(socket: net.Socket, err: unknown, taken: (bytes: number) => void): void {
	logEnclaveError("frame", err)
	const framed = frame(encodeErrorResponse(err))
	taken(framed.length)
	socket.end(framed, () => socket.destroy())
}

/**
 * Logs an error of the enclave's own to stderr as its stage and class name; a code the caller is answered with is not
 * logged. Never a message or stack: those can carry request bytes, and a request decides how many are written.
 */
export function logEnclaveError(stage: string, err: unknown): void {
	if (errorCode(err) !== "UNAVAILABLE") return
	const name = err instanceof Error && /^[A-Za-z]{1,64}$/.test(err.name) ? err.name : "Error"
	console.error(`[oxide-tee enclave] ${stage} error: ${name}`)
}
