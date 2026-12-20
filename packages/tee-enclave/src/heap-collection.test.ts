import { spawn } from "node:child_process"
import { once } from "node:events"
import * as net from "node:net"
import { fileURLToPath } from "node:url"
import { MessageChannel, type MessagePort } from "node:worker_threads"

import { afterEach, describe, expect, it, vi } from "vitest"

import { FrameReader, MAX_MESSAGE_SIZE, frame } from "./framing"
import { serveRequests } from "./request-worker"
import {
	COLLECT_EVERY_BYTES,
	type EnclaveDispatcher,
	SERVER_LIMITS,
	collectGarbage,
	collectionBudget,
	processFrame,
	startRpcServer,
} from "./rpc"
import type { WorkerPoolMessage } from "./worker-pool"

const SENDING_CLIENT = fileURLToPath(new URL("./testing/sending-client.ts", import.meta.url))
const SMALL = frame(JSON.stringify({ method: "getAttestation" }))
// Each in a buffer of its own: a view's whole buffer travels with it, and a small one may share a pooled one.
const small = () => new Uint8Array(SMALL.subarray(4))
// Answered REQUEST_MALFORMED: not JSON.
const junk = (bytes: number) => new Uint8Array(bytes).fill(0x78)
// An answer of just over an eighth of the threshold, so seven share no collection and an eighth reaches one.
const EIGHTH = "x".repeat(COLLECT_EVERY_BYTES / 8)

function dispatcher(handle: () => Promise<unknown> = () => Promise.resolve("served")): EnclaveDispatcher {
	return {
		isPlaintextAllowed: () => true,
		isSealedAllowed: () => true,
		handle,
		openEncryptedPayload: () => Promise.reject(new Error("unused")),
	}
}

describe("a collection budget", () => {
	it("collects once per crossing and carries only the remainder past it", () => {
		const collect = vi.fn()
		const taken = collectionBudget(collect)
		taken(COLLECT_EVERY_BYTES + 1)
		taken(COLLECT_EVERY_BYTES - 1)
		expect(collect).toHaveBeenCalledTimes(2)
		taken(COLLECT_EVERY_BYTES - 1)
		taken(COLLECT_EVERY_BYTES + 1)
		taken(COLLECT_EVERY_BYTES - 1)
		expect(collect).toHaveBeenCalledTimes(3)
	})
})

describe("a request worker's collections", () => {
	const ports: MessagePort[] = []
	afterEach(() => {
		for (const port of ports.splice(0)) port.close()
	})

	function serve(d: EnclaveDispatcher, collect: () => void = vi.fn(), onRequest?: (payload: Uint8Array) => void) {
		const { port1, port2 } = new MessageChannel()
		ports.push(port1, port2)
		if (onRequest) port1.on("message", (msg: { kind: string; payload: Uint8Array }) => msg.kind === "request" && onRequest(msg.payload))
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
		void ask(small())
		await ask(junk(COLLECT_EVERY_BYTES / 2))
		expect(collect).not.toHaveBeenCalled()
		await ask(junk(COLLECT_EVERY_BYTES / 2))
		expect(collect).toHaveBeenCalledTimes(1)
	})

	it("counts the bytes of its answers, so small requests share one collection and still reach it", async () => {
		const { collect, ask } = serve(dispatcher(() => Promise.resolve(EIGHTH)))
		for (let i = 0; i < 7; i++) await ask(small())
		expect(collect).not.toHaveBeenCalled()
		await ask(small())
		expect(collect).toHaveBeenCalledTimes(1)
	})

	it("holds no request through the collection its answer triggers", async () => {
		let request: WeakRef<Uint8Array> | undefined
		const freed: boolean[] = []
		// A task later, so the reference made on arrival no longer keeps the request; the answer crosses the threshold alone.
		const late = dispatcher(() => new Promise((resolve) => setTimeout(() => resolve("x".repeat(COLLECT_EVERY_BYTES)), 5)))
		const collect = () => {
			collectGarbage()
			freed.push(request!.deref() === undefined)
		}
		const { ask } = serve(late, collect, (payload) => {
			request = new WeakRef(payload)
		})
		await ask(small())
		expect(freed).toEqual([true])
	})
})

describe("the server's collections", () => {
	let server: net.Server | undefined
	afterEach(() => {
		server?.close()
		server = undefined
	})

	async function listen(collect: () => void, d = dispatcher()): Promise<number> {
		server = startRpcServer((payload) => processFrame(d, payload), { port: 0, host: "127.0.0.1" }, undefined, SERVER_LIMITS, collect)
		await new Promise<void>((resolve) => server!.once("listening", resolve))
		return (server!.address() as net.AddressInfo).port
	}

	/** Sends `bytes` and resolves once the connection closes; `awaitAnswer` keeps it open until the answer arrives. */
	function send(port: number, bytes: Buffer, awaitAnswer: boolean): Promise<void> {
		return new Promise((resolve) => {
			const reader = new FrameReader()
			const client = net.connect(port, "127.0.0.1", () => client.write(bytes, () => awaitAnswer || client.end()))
			client.on("data", (chunk) => reader.push(chunk).length > 0 && client.end())
			client.on("close", () => resolve())
			client.on("error", () => {})
		})
	}

	it("counts the bytes of its answers, so small requests share one collection and still reach it", async () => {
		const collect = vi.fn()
		const port = await listen(
			collect,
			dispatcher(() => Promise.resolve(EIGHTH)),
		)
		for (let i = 0; i < 7; i++) await send(port, SMALL, true)
		expect(collect).not.toHaveBeenCalled()
		await send(port, SMALL, true)
		expect(collect).toHaveBeenCalledTimes(1)
	})

	it("counts the bytes of frames closed before they are complete, across connections", async () => {
		const collect = vi.fn()
		const port = await listen(collect)
		const partial = Buffer.alloc(COLLECT_EVERY_BYTES / 2, 0x78)
		partial.writeUInt32BE(MAX_MESSAGE_SIZE, 0)
		await send(port, partial, false)
		await new Promise((r) => setTimeout(r, 50))
		expect(collect).not.toHaveBeenCalled()
		await send(port, partial, false)
		await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(1))
	})

	it("collects nothing for what a client sends past its frame, and closes the connection once it is answered or refused", async () => {
		const collect = vi.fn()
		const handle = vi.fn(() => new Promise<unknown>((resolve) => setTimeout(() => resolve("served"), 300)))
		// The answer waits long enough for a server still reading to take in what the client sends after its frame.
		const port = await listen(collect, dispatcher(handle))
		const clients = ["answered", "refused"].map((kind) =>
			spawn(process.execPath, [SENDING_CLIENT, String(port), kind, String(COLLECT_EVERY_BYTES)], { stdio: "ignore" }),
		)
		const exits = await Promise.all(clients.map(async (client) => (await once(client, "exit"))[0]))
		expect([exits, handle.mock.calls.length, collect.mock.calls.length]).toEqual([[0, 0], 1, 0])
	})
})
