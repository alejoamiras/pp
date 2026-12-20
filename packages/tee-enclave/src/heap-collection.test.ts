import * as net from "node:net"
import { MessageChannel, type MessagePort } from "node:worker_threads"

import { afterEach, describe, expect, it, vi } from "vitest"

import { FrameReader, MAX_MESSAGE_SIZE, frame } from "./framing"
import { serveRequests } from "./request-worker"
import { COLLECT_EVERY_BYTES, type EnclaveDispatcher, SERVER_LIMITS, processFrame, startRpcServer } from "./rpc"
import type { WorkerPoolMessage } from "./worker-pool"

const SMALL = frame(JSON.stringify({ method: "getAttestation" }))
// Answered REQUEST_MALFORMED: not JSON.
const junk = (bytes: number) => new Uint8Array(bytes).fill(0x78)

function dispatcher(handle: () => Promise<unknown> = () => Promise.resolve("served")): EnclaveDispatcher {
	return {
		isPlaintextAllowed: () => true,
		isSealedAllowed: () => true,
		handle,
		openEncryptedPayload: () => Promise.reject(new Error("unused")),
	}
}

describe("a request worker's collections", () => {
	const ports: MessagePort[] = []
	afterEach(() => {
		for (const port of ports.splice(0)) port.close()
	})

	function serve(d: EnclaveDispatcher) {
		const { port1, port2 } = new MessageChannel()
		ports.push(port1, port2)
		const collect = vi.fn()
		serveRequests(port1, d, { answer: () => {} }, collect)
		const waiting = new Map<number, (response: string) => void>()
		port2.on("message", (msg: WorkerPoolMessage) => {
			if (msg.kind === "response") waiting.get(msg.id)?.(msg.response)
		})
		let next = 0
		const ask = (payload: Uint8Array) =>
			new Promise<string>((resolve) => {
				const id = next++
				waiting.set(id, resolve)
				port2.postMessage({ kind: "request", id, payload })
			})
		return { collect, ask }
	}

	it("collects once the requests it answered reach the threshold, while another is still open", async () => {
		const { collect, ask } = serve(dispatcher(() => new Promise(() => {})))
		void ask(SMALL.subarray(4))
		await ask(junk(COLLECT_EVERY_BYTES / 2))
		expect(collect).not.toHaveBeenCalled()
		await ask(junk(COLLECT_EVERY_BYTES / 2))
		expect(collect).toHaveBeenCalledTimes(1)
	})

	it("shares one collection among requests smaller than the threshold", async () => {
		const { collect, ask } = serve(dispatcher())
		for (let i = 0; i < 64; i++) expect(JSON.parse(await ask(SMALL.subarray(4)))).toEqual({ ok: true, result: "served" })
		expect(collect).not.toHaveBeenCalled()
	})
})

describe("the server's collections", () => {
	let server: net.Server | undefined
	afterEach(() => {
		server?.close()
		server = undefined
	})

	async function listen(collect: () => void): Promise<number> {
		const d = dispatcher()
		server = startRpcServer((payload) => processFrame(d, payload), { port: 0, host: "127.0.0.1" }, undefined, SERVER_LIMITS, collect)
		await new Promise<void>((resolve) => server!.once("listening", resolve))
		return (server!.address() as net.AddressInfo).port
	}

	function send(port: number, bytes: Buffer, awaitAnswer: boolean): Promise<void> {
		return new Promise((resolve, reject) => {
			const reader = new FrameReader()
			const client = net.connect(port, "127.0.0.1", () => client.write(bytes, () => awaitAnswer || client.end()))
			client.on("data", (chunk) => reader.push(chunk).length > 0 && client.end())
			client.on("close", () => resolve())
			client.on("error", reject)
		})
	}

	it("shares one collection among frames smaller than the threshold", async () => {
		const collect = vi.fn()
		const port = await listen(collect)
		for (let i = 0; i < 64; i++) await send(port, SMALL, true)
		expect(collect).not.toHaveBeenCalled()
	})

	it("counts the bytes of a frame closed before it is complete", async () => {
		const collect = vi.fn()
		const port = await listen(collect)
		const partial = Buffer.alloc(COLLECT_EVERY_BYTES, 0x78)
		partial.writeUInt32BE(MAX_MESSAGE_SIZE, 0)
		await send(port, partial, false)
		await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(1))
	})
})
