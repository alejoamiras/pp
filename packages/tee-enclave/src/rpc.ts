// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/rpc.ts.
// Changed: file name, imports and formatting; the session answers only getAttestation and refuses any other method;
// LocalTeeSigner, PortalLink, PortalDomain, the disclosed-domain checks and ANCHOR_HEADER are gone; getAttestation
// parses its params against the method table.

import { type RpcMethod, decodeRequest, encodeEncryptedResponse, encodeErrorResponse, encodeOkResponse, parseParams } from "./codec"
import { openRequest } from "./encryption"
import { FrameReader, frame } from "./framing"

import * as net from "node:net"

import type { SignatureBudget } from "./signature-budget"
import type { EnclaveKeyMaterial } from "./worker-data"

export interface EnclaveDispatcher {
	handle(method: RpcMethod, params: unknown): Promise<unknown>
	isPlaintextAllowed(method: RpcMethod): boolean
	openEncryptedPayload(payload: Buffer): Promise<{
		innerPlaintext: Buffer
		sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>
	}>
}

/**
 * Methods clients are allowed to call without encryption. Currently only the bootstrap RPC —
 * everything else carries private payloads and must be tunneled through HPKE.
 */
const PLAINTEXT_METHODS: ReadonlySet<RpcMethod> = new Set(["getAttestation"])

/**
 * Per-worker dispatcher over the shared enclave key material and signature budget. It answers only
 * `getAttestation`; a signing method arrives with its own entry in the codec's method table.
 */
export class EnclaveSession implements EnclaveDispatcher {
	constructor(
		private readonly material: EnclaveKeyMaterial,
		// biome-ignore lint/correctness/noUnusedPrivateClassMembers: every signature a method signs draws on it; none is in the table yet.
		private readonly budget: SignatureBudget,
	) {}

	isPlaintextAllowed(method: RpcMethod): boolean {
		return PLAINTEXT_METHODS.has(method)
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
		// Unreachable while the method table holds only getAttestation; refuses rather than falls through if it grows.
		throw new Error(`Unknown RPC method: ${method satisfies never}`)
	}
}

/** Turns one request frame into a response JSON string. Never throws. */
export type FrameHandler = (payload: Buffer) => Promise<string>

/**
 * Bind a framed-RPC server to a socket. Every connection carries one request frame, gets one
 * response frame, then closes — matches the round-trip pattern the client transport expects.
 */
export function startRpcServer(handleRequest: FrameHandler, listen: net.ListenOptions, onError?: (err: unknown) => void): net.Server {
	const server = net.createServer((socket) => {
		const reader = new FrameReader()
		let handled = false

		socket.on("data", (chunk: Buffer) => {
			if (handled) {
				return
			}
			let frames: Buffer[]
			try {
				frames = reader.push(chunk)
			} catch (err) {
				sendErrorAndClose(socket, err)
				handled = true
				return
			}
			if (frames.length === 0) {
				return
			}
			handled = true
			respond(socket, handleRequest, frames[0]).catch((err) => {
				logEnclaveError("respond", err)
				socket.destroy()
			})
		})

		socket.on("error", (err) => {
			if (onError) {
				onError(err)
			}
		})
	})
	server.listen(listen)
	return server
}

async function respond(socket: net.Socket, handleRequest: FrameHandler, payload: Buffer): Promise<void> {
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
		framed = frame(encodeErrorResponse(new Error("response too large")))
	}
	socket.write(framed)
	socket.end()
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

async function dispatchFrame(dispatcher: EnclaveDispatcher, payload: Buffer): Promise<string> {
	const req = await decodeRequest(payload.toString("utf8"))
	if (req.kind === "plaintext") {
		if (!dispatcher.isPlaintextAllowed(req.method)) {
			throw new Error(`method not allowed in plaintext: ${req.method}`)
		}
		const result = await dispatcher.handle(req.method, req.params)
		return encodeOkResponse(result)
	}
	const opened = await dispatcher.openEncryptedPayload(req.payload)
	const innerJson = opened.innerPlaintext.toString("utf8")
	const innerResponseJson = await dispatchInner(dispatcher, innerJson)
	const sealed = await opened.sealResponse(Buffer.from(innerResponseJson, "utf8"))
	return encodeEncryptedResponse(sealed)
}

async function dispatchInner(dispatcher: EnclaveDispatcher, innerJson: string): Promise<string> {
	try {
		const inner = await decodeRequest(innerJson)
		if (inner.kind !== "plaintext") {
			throw new Error("encrypted-in-encrypted requests are not allowed")
		}
		const result = await dispatcher.handle(inner.method, inner.params)
		return encodeOkResponse(result)
	} catch (err) {
		logEnclaveError("inner", err)
		return encodeErrorResponse(err)
	}
}

function sendErrorAndClose(socket: net.Socket, err: unknown): void {
	logEnclaveError("frame", err)
	try {
		socket.write(frame(encodeErrorResponse(err)))
	} finally {
		socket.end()
	}
}

/**
 * Log dispatch errors to stderr so the enclave's journalctl shows them.
 *
 * The error message can embed private info (balance amounts, refund `l2Recipient`); safe to log only because
 * production seals enclave stderr in the Nitro VM.
 */
export function logEnclaveError(stage: string, err: unknown): void {
	const e = err instanceof Error ? err : new Error(String(err))
	let detail: string
	try {
		// `.stack`/`.message` materialize the message string, which can overflow V8's max length for an amplified ZodError
		// and throw ERR_STRING_TOO_LONG. Logging must never throw.
		detail = e.stack ?? e.message
	} catch {
		detail = "<error detail too large to render>"
	}
	console.error(`[oxide-tee enclave] ${stage} error:`, detail)
}
