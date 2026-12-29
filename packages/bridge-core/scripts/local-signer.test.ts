import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import * as net from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { recoverAddress } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { SYNTHETIC_CORE as CORE, nextCheckpoint, settleWorld } from "@pp/tee-policy/fixtures/synthetic"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { checkSettle, cosignExitDigestV2 } from "@pp/tee-policy/settle"
import { groupGone, signalGroup } from "@pp/run-isolation/process-group"
import { decodeFunctionData, encodeFunctionResult, type Hex } from "viem"
import { afterEach, describe, expect, it } from "vitest"
import { ROLLUP_READS } from "../src/client/exits-chain"
import { policyExitCosigner } from "../src/client/policy-signer"
import type { ExitTicket } from "../src/client/types"
import { type ArchiveGuard, guardSettle, type HostRefusal, listeningPort, startHost, startLocalSigner } from "./local-signer"
import { startHttpFront } from "./local-signer-http"

const ZERO: Hex = `0x${"00".repeat(32)}`
const FINALIZED = { number: "0x20", hash: `0x${"f1".repeat(32)}` as Hex }
const ROLLUP: Hex = "0x00000000000000000000000000000000000a0001"

/** The L1 the host reads: the rollup's proven checkpoint and archives, as of the finalized block only. */
type Chain = { proven: bigint; roots: Map<bigint, Hex>; down?: boolean; noFinalized?: boolean }

const guardOf = (chain: Chain): ArchiveGuard => ({
	rollup: ROLLUP,
	teeRegistries: [CORE.teeRegistry],
	reader: {
		request: (async ({ method, params }: { method: string; params: unknown[] }) => {
			if (chain.down) throw new Error("the node is down")
			if (method === "eth_getBlockByNumber" && params[0] === "finalized") return chain.noFinalized ? null : FINALIZED
			const [call, at] = params as [{ to: Hex; data: Hex }, { blockHash: Hex }]
			if (method !== "eth_call" || call.to !== ROLLUP || at.blockHash !== FINALIZED.hash)
				throw new Error("not a finalized rollup read")
			const { functionName, args } = decodeFunctionData({ abi: ROLLUP_READS, data: call.data })
			if (functionName === "getProvenCheckpointNumber")
				return encodeFunctionResult({ abi: ROLLUP_READS, functionName, result: chain.proven })
			return encodeFunctionResult({ abi: ROLLUP_READS, functionName, result: chain.roots.get(args[0]) ?? ZERO })
		}) as never,
	},
})

const frame = (text: string) => {
	const body = Buffer.from(text)
	const head = Buffer.alloc(4)
	head.writeUInt32BE(body.length, 0)
	return Buffer.concat([head, body])
}

/** One request frame to `port`, and its response frame's text. */
function roundTrip(port: number, bytes: Uint8Array): Promise<string> {
	return new Promise((resolve, reject) => {
		let held = Buffer.alloc(0)
		const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
		client.on("data", (chunk) => {
			held = Buffer.concat([held, chunk])
			if (held.length >= 4 && held.length >= 4 + held.readUInt32BE(0)) {
				client.end()
				resolve(held.subarray(4, 4 + held.readUInt32BE(0)).toString())
			}
		})
		client.on("error", reject)
	})
}

const settleFrame = (params: unknown, pad = "") => frame(jsonStringify({ method: "cosignSettle", params }) + pad)
const settle = (port: number, params: unknown, pad?: string) => roundTrip(port, settleFrame(params, pad))
const refusal = (code: HostRefusal | string) => JSON.stringify({ ok: false, error: code }).padEnd(512, " ")
const listening = (server: net.Server) =>
	new Promise<number>((resolve) => server.once("listening", () => resolve((server.address() as net.AddressInfo).port)))

// Last registered, first closed: a stand-in enclave's server waits for its connections, which the host in front of it
// closes only when it closes itself.
const closers: (() => unknown)[] = []

/** Runs and empties `list`, last registered first, every closer though some throw; then throws what they threw. */
async function closeAll(list: (() => unknown)[]): Promise<void> {
	const errors: unknown[] = []
	for (const close of list.splice(0).reverse()) {
		try {
			await close()
		} catch (e) {
			errors.push(e)
		}
	}
	if (errors.length === 1) throw errors[0]
	if (errors.length > 1) throw new AggregateError(errors, `${errors.length} closers failed`)
}

// Past the slowest closer's own bounds, so each reports its own failure: a group's 5 s, then a run directory's 20 s.
afterEach(() => closeAll(closers), 35_000)

const LOOPBACK = { port: 0, host: "127.0.0.1" }

/** Polls `done` until it holds, for at most 10 s. */
async function until(done: () => boolean) {
	for (let i = 0; i < 500 && !done(); i++) await sleep(20)
	expect(done()).toBe(true)
}

/** Sends `bytes` on a fresh connection to `port` and leaves without reading the answer. */
const sendAndLeave = (port: number, bytes: Buffer) =>
	new Promise<void>((resolve) => {
		const client = net.connect(port, "127.0.0.1", () =>
			client.write(bytes, () => {
				client.destroy()
				resolve()
			}),
		)
	})

/**
 * A stand-in enclave that keeps the bytes it is sent and counts its connections, each a signature the real one
 * could have spent.
 */
async function countingEnclave() {
	const seen: Buffer[] = []
	const state = { connections: 0 }
	const server = net.createServer((socket) => {
		state.connections++
		socket.on("error", () => {})
		socket.on("data", (chunk) => {
			seen.push(chunk)
			if (!socket.writableEnded) socket.end(frame("answered by the enclave"))
		})
	})
	server.listen({ port: 0, host: "127.0.0.1" })
	closers.push(() => new Promise((r) => server.close(r)))
	return { port: await listening(server), seen, state }
}

/** A stand-in enclave that takes connections and never answers; `open` counts those not yet closed. */
async function silentEnclave() {
	const state = { connections: 0, open: 0 }
	const server = net.createServer((socket) => {
		state.connections++
		state.open++
		socket
			.on("error", () => {})
			.once("close", () => state.open--)
			.resume()
	})
	server.listen({ port: 0, host: "127.0.0.1" })
	closers.push(() => new Promise((r) => server.close(r)))
	return { port: await listening(server), state }
}

/** Sends `bytes` on a fresh connection to `port` and keeps it open. */
async function sendAndStay(port: number, bytes: Buffer) {
	const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
	client.on("error", () => {})
	closers.push(() => client.destroy())
	await once(client, "connect")
}

/** Whether a connection to `host`:`port` opens within 2 s. */
const connects = (port: number, host: string) =>
	new Promise<boolean>((resolve) => {
		const socket = net.connect({ port, host, timeout: 2_000 })
		const done = (opened: boolean) => {
			socket.destroy()
			resolve(opened)
		}
		socket
			.once("connect", () => done(true))
			.once("error", () => done(false))
			.once("timeout", () => done(false))
	})

/** `g` with every L1 read held until `release` is called; `started` counts the reads begun. */
function heldReads(g: ArchiveGuard) {
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const state = { started: 0 }
	const read = g.reader.request
	g.reader = {
		request: (async (a: never) => {
			state.started++
			return gate.then(() => read(a))
		}) as never,
	}
	return { release, state }
}

describe("the suite's own cleanup", () => {
	it("runs every closer, last registered first, though some throw, then throws what they threw", async () => {
		const ran: string[] = []
		const one = [() => ran.push("a"), () => Promise.reject(new Error("b failed")), () => ran.push("c")]
		await expect(closeAll(one)).rejects.toThrow("b failed")
		expect([ran, one]).toEqual([["c", "a"], []])
		ran.length = 0
		const two = [
			() => {
				throw new Error("a failed")
			},
			() => ran.push("b"),
			() => Promise.reject(new Error("c failed")),
		]
		const thrown = await closeAll(two).catch((e: unknown) => e)
		expect(thrown).toBeInstanceOf(AggregateError)
		expect((thrown as AggregateError).errors.map((e: Error) => e.message)).toEqual(["c failed", "a failed"])
		expect(ran).toEqual(["b"])
	})
})

describe("the local host's archive guard", () => {
	/** `chain` sees the honest request's root. */
	type Case = {
		why: string
		code: HostRefusal
		chain?: (root: Hex) => Partial<Chain>
		request?: (r: SettleRequestV2) => unknown
		/** JSON whitespace after the request, which leaves its meaning alone. */
		pad?: number
	}
	const CASES: Case[] = [
		{
			why: "a root that is not archiveAt(N)",
			code: "ARCHIVE_UNPROVEN",
			request: (r) => ({ ...r, archiveRoot: `0x${"01".repeat(32)}` }),
		},
		{ why: "a checkpoint above the proven tip", code: "ARCHIVE_UNPROVEN", chain: () => ({ proven: 6n }) },
		{
			why: "checkpoint 0, which the schema refuses before the guard",
			code: "REQUEST_MALFORMED",
			request: (r) => ({ ...r, checkpointNumber: 0n }),
		},
		{ why: "a node with no finalized block", code: "UNAVAILABLE", chain: () => ({ noFinalized: true }) },
		{
			why: "a checkpoint with no archive",
			code: "ARCHIVE_UNPROVEN",
			chain: () => ({ roots: new Map() }),
			request: (r) => ({ ...r, archiveRoot: ZERO }),
		},
		{
			why: "a registry outside the deployment's set",
			code: "REGISTRY_REFUSED",
			request: (r) => ({ ...r, core: { ...r.core, teeRegistry: "0x7e00000000000000000000000000000000000008" } }),
		},
		{ why: "an L1 read that fails", code: "UNAVAILABLE", chain: () => ({ down: true }) },
		{ why: "a request the schema does not take", code: "REQUEST_MALFORMED", request: (r) => ({ ...r, indexInTx: -1 }) },
		{
			why: "an array past the schema's bound",
			code: "REQUEST_MALFORMED",
			request: (r) => {
				const hints = r.tx.txEffectsHints
				return { ...r, tx: { ...r.tx, txEffectsHints: { ...hints, siblingPath: Array(100).fill(hints.siblingPath[0]) } } }
			},
		},
		{ why: "a request past the enclave's settle cap", code: "REQUEST_MALFORMED", pad: 128 * 1024 },
	]

	it.each(CASES)("answers $why with $code and sends the enclave nothing, then forwards an honest request", async (c) => {
		const { request } = await settleWorld(CORE)
		const chain: Chain = { proven: 7n, roots: new Map([[7n, request.archiveRoot]]), ...c.chain?.(request.archiveRoot) }
		const enclave = await countingEnclave()
		const host = startHost(guardOf(chain), enclave.port, LOOPBACK)
		closers.push(host.close)
		const port = await listening(host.server)
		expect(await settle(port, (c.request ?? ((r) => r))(request), " ".repeat(c.pad ?? 0))).toBe(refusal(c.code))
		expect(enclave.seen).toHaveLength(0)
		Object.assign(chain, { proven: 7n, roots: new Map([[7n, request.archiveRoot]]), down: false, noFinalized: false })
		expect(await settle(port, request)).toBe("answered by the enclave")
		expect(Buffer.concat(enclave.seen).equals(settleFrame(request))).toBe(true)
	})

	it("copies the portal's archive checks, whatever the hex case of the request's registry or the set's", async () => {
		const { request } = await settleWorld(CORE)
		const root = request.archiveRoot
		const g = guardOf({
			proven: 7n,
			roots: new Map([
				[0n, root],
				[7n, root],
			]),
		})
		const upper = `0x${CORE.teeRegistry.slice(2).toUpperCase()}` as Hex
		expect(await guardSettle(g, { ...request, checkpointNumber: 0n })).toBe("ARCHIVE_UNPROVEN")
		expect(await guardSettle(g, { ...request, core: { ...request.core, teeRegistry: upper } })).toBeUndefined()
		expect(await guardSettle({ ...g, teeRegistries: [upper] }, request)).toBeUndefined()
	})

	it("refuses a frame that declares more than the enclave's frame cap, before its body arrives", async () => {
		const enclave = await countingEnclave()
		const host = startHost(guardOf({ proven: 7n, roots: new Map() }), enclave.port, LOOPBACK)
		closers.push(host.close)
		const header = Buffer.alloc(4)
		header.writeUInt32BE(9 * 1024 * 1024 + 1, 0)
		expect(await roundTrip(await listening(host.server), header)).toBe(refusal("REQUEST_MALFORMED"))
		expect(enclave.state.connections).toBe(0)
	})

	it("answers UNAVAILABLE when the enclave cannot be reached", async () => {
		const gone = net.createServer()
		const port = await listening(gone.listen(LOOPBACK))
		await new Promise((r) => gone.close(r))
		const host = startHost(guardOf({ proven: 7n, roots: new Map() }), port, LOOPBACK)
		closers.push(host.close)
		expect(await roundTrip(await listening(host.server), frame(JSON.stringify({ method: "getAttestation" })))).toBe(
			refusal("UNAVAILABLE"),
		)
	})

	it("binds a loopback address only: never every interface, a name or a path", () => {
		const g = guardOf({ proven: 7n, roots: new Map() })
		const off = [
			{ port: 0 },
			{ host: "0.0.0.0", port: 0 },
			{ host: "::", port: 0 },
			{ host: "localhost", port: 0 },
			{ ...LOOPBACK, path: "frames.sock" },
		]
		for (const listen of off) expect(() => startHost(g, 1, listen), JSON.stringify(listen)).toThrow(/binds a loopback address only/)
	})

	it("forwards every other request unchanged", async () => {
		const enclave = await countingEnclave()
		const host = startHost(guardOf({ proven: 7n, roots: new Map() }), enclave.port, LOOPBACK)
		closers.push(host.close)
		const sent = frame(JSON.stringify({ method: "getAttestation" }))
		expect(await roundTrip(await listening(host.server), sent)).toBe("answered by the enclave")
		expect(Buffer.concat(enclave.seen).equals(sent)).toBe(true)
	})

	it("holds each connection's slot until its answer, though its client has gone, and answers one past 64 BUSY", async () => {
		const { request } = await settleWorld(CORE)
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const g = guardOf({ proven: 7n, roots: new Map([[7n, request.archiveRoot]]) })
		const read = g.reader.request
		g.reader = { request: (async (a: never) => gate.then(() => read(a))) as never }
		const enclave = await countingEnclave()
		const host = startHost(g, enclave.port, LOOPBACK)
		closers.push(host.close)
		const port = await listening(host.server)
		await Promise.all(Array.from({ length: 64 }, () => sendAndLeave(port, settleFrame(request))))
		// Time for the host to see all 64 clients close; their slots stay held while their answers wait on L1.
		await sleep(200)
		expect(await settle(port, request)).toBe(refusal("BUSY"))
		release()
		await until(() => enclave.state.connections === 64)
		let answer = refusal("BUSY")
		for (let i = 0; i < 100 && answer === refusal("BUSY"); i++) answer = await settle(port, request)
		expect(answer).toBe("answered by the enclave")
	}, 30_000)

	it("forwards a settle request at the enclave's cap, and refuses one a byte over", async () => {
		const { request } = await settleWorld(CORE)
		const enclave = await countingEnclave()
		const host = startHost(guardOf({ proven: 7n, roots: new Map([[7n, request.archiveRoot]]) }), enclave.port, LOOPBACK)
		closers.push(host.close)
		const port = await listening(host.server)
		const pad = " ".repeat(128 * 1024 - Buffer.byteLength(jsonStringify({ method: "cosignSettle", params: request })))
		expect(await settle(port, request, pad)).toBe("answered by the enclave")
		expect(await settle(port, request, `${pad} `)).toBe(refusal("REQUEST_MALFORMED"))
		expect(enclave.state.connections).toBe(1)
	})

	it("holds the slot of an answered connection its client keeps open", async () => {
		const enclave = await countingEnclave()
		const host = startHost(guardOf({ proven: 7n, roots: new Map() }), enclave.port, LOOPBACK)
		closers.push(host.close)
		const port = await listening(host.server)
		const request = frame(JSON.stringify({ method: "getAttestation" }))
		const open = await Promise.all(
			Array.from({ length: 64 }, async () => {
				const client = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () => client.write(request))
				client.on("error", () => {}).resume()
				await once(client, "end")
				return client
			}),
		)
		expect(await roundTrip(port, request)).toBe(refusal("BUSY"))
		for (const client of open) client.destroy()
		let answer = refusal("BUSY")
		for (let i = 0; i < 100 && answer === refusal("BUSY"); i++) answer = await roundTrip(port, request)
		expect(answer).toBe("answered by the enclave")
	}, 30_000)

	it("reads the enclave's port only from a whole listening line, however its chunks split", async () => {
		const output = new PassThrough()
		const port = listeningPort(output)
		output.write("[oxide-tee enclave] listening on 127.0.0.1:12")
		output.write("34\r\n")
		expect(await port).toBe(1234)
	})

	it("ends its forwards in flight when it closes, and starts none after", async () => {
		const { request } = await settleWorld(CORE)
		const g = guardOf({ proven: 7n, roots: new Map([[7n, request.archiveRoot]]) })
		const held = heldReads(g)
		const enclave = await silentEnclave()
		const host = startHost(g, enclave.port, LOOPBACK)
		closers.push(host.close)
		const port = await listening(host.server)
		await sendAndStay(port, frame(JSON.stringify({ method: "getAttestation" })))
		await sendAndStay(port, settleFrame(request))
		await until(() => enclave.state.open === 1 && held.state.started > 0)
		const closing = host.close()
		expect(host.close()).toBe(closing)
		await closing
		held.release()
		await until(() => enclave.state.open === 0)
		await sleep(100)
		expect(enclave.state.connections).toBe(1)
	}, 30_000)
})

const ORIGIN = "http://localhost:5173"
const ATTEST = JSON.stringify({ method: "getAttestation" })
const MAX_FRAME_BYTES = 9 * 1024 * 1024

type Reply = { status: number; headers: Record<string, string>; body: string }

/** The reply at the start of `bytes`, once its head and the body its Content-Length declares have all arrived. */
function replyIn(bytes: Buffer): Reply | undefined {
	const end = bytes.indexOf("\r\n\r\n")
	if (end === -1) return undefined
	const [status = "", ...lines] = bytes.subarray(0, end).toString().split("\r\n")
	const headers = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]))
	const length = Number(headers["content-length"] ?? 0)
	if (bytes.length < end + 4 + length) return undefined
	return { status: Number(status.split(" ")[1]), headers, body: bytes.subarray(end + 4, end + 4 + length).toString() }
}

/** Sends `bytes` on a fresh connection to `port` and reads one reply, which may come before the request is whole. */
function exchange(port: number, bytes: Buffer): Promise<Reply> {
	return new Promise((resolve, reject) => {
		let held = Buffer.alloc(0)
		const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
		client.on("error", () => {})
		client.on("data", (chunk) => {
			held = Buffer.concat([held, chunk])
			const reply = replyIn(held)
			if (!reply) return
			resolve(reply)
			client.destroy()
		})
		client.once("close", () => reject(new Error(`the connection closed before a whole reply: ${held}`)))
	})
}

/**
 * An HTTP/1.1 request as a page sends one: a POST of `body` to /rpc from `ORIGIN`. Each of `headers` replaces the
 * page's own, and an undefined one drops it.
 */
function request(port: number, body: string, headers: Record<string, string | undefined> = {}, line = "POST /rpc HTTP/1.1") {
	const all = {
		Host: `127.0.0.1:${port}`,
		Origin: ORIGIN,
		"Content-Type": "application/json",
		"Content-Length": String(Buffer.byteLength(body)),
		...headers,
	}
	const head = [line, ...Object.entries(all).flatMap(([k, v]) => (v === undefined ? [] : [`${k}: ${v}`]))]
	return Buffer.from(`${head.join("\r\n")}\r\n\r\n${body}`)
}

const call = (port: number, body: string, headers?: Record<string, string | undefined>, line?: string) =>
	exchange(port, request(port, body, headers, line))

/** A request that declares a body and sends none, so only a reply made before reading one arrives. */
const bodiless = (port: number, headers: Record<string, string | undefined> = {}, line?: string) =>
	call(port, "", { "Content-Length": "64", ...headers }, line)

/** The front on a port the OS picks, for `ORIGIN`, in front of `enclavePort`; closed after the test. */
async function httpFront(enclavePort: number, g: ArchiveGuard = guardOf({ proven: 7n, roots: new Map() })) {
	const front = await startHttpFront(g, enclavePort, { port: 0, origin: ORIGIN })
	closers.push(front.close)
	return { url: front.url, port: Number(new URL(front.url).port) }
}

describe("the local host's HTTP front", () => {
	it("binds 127.0.0.1 alone, on the port the OS picks, and names its own origin", async () => {
		const enclave = await countingEnclave()
		const { url, port } = await httpFront(enclave.port)
		const parsed = new URL(url)
		expect([parsed.protocol, parsed.hostname, parsed.pathname, parsed.origin]).toEqual(["http:", "127.0.0.1", "/", url])
		expect(port).toBeGreaterThan(0)
		expect(await connects(port, "127.0.0.1")).toBe(true)
		// Linux routes all of 127/8 to loopback, so a wildcard bind would take this connection.
		expect(await connects(port, "127.0.0.2")).toBe(false)
		expect(await connects(port, "::1")).toBe(false)
	})

	it("refuses an origin option other than http://localhost:<port> or http://127.0.0.1:<port>, and a port out of range", async () => {
		const enclave = await countingEnclave()
		const g = guardOf({ proven: 7n, roots: new Map() })
		const origins = [
			"http://localhost",
			"https://localhost:5173",
			"http://localhost:5173/",
			"http://localhost:0",
			"http://localhost:05173",
			"http://LOCALHOST:5173",
			"http://[::1]:5173",
			"http://10.0.0.2:5173",
			"http://app.localhost:5173",
			"http://u@localhost:5173",
			"null",
			"*",
		]
		for (const origin of origins) await expect(startHttpFront(g, enclave.port, { port: 0, origin }), origin).rejects.toThrow(origin)
		for (const port of [-1, 65_536, 1.5, Number.NaN])
			await expect(startHttpFront(g, enclave.port, { port, origin: ORIGIN }), String(port)).rejects.toThrow("port")
		const own = await startHttpFront(g, enclave.port, { port: 0, origin: "http://127.0.0.1:5173" })
		await own.close()
	})

	it("refuses a Host other than 127.0.0.1:<port> or localhost:<port>, a rebound name included, before reading a body", async () => {
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port)
		const hosts = [
			`rebound.example:${port}`,
			`127.0.0.1:${port}.rebound.example`,
			"127.0.0.1",
			`localhost:${port + 1}`,
			`[::1]:${port}`,
			`LOCALHOST:${port}`,
			undefined,
		]
		for (const Host of hosts) expect((await bodiless(port, { Host })).status, String(Host)).toBe(403)
		const twice = request(port, "", { "Content-Length": "64", Host: `127.0.0.1:${port}\r\nHost: rebound.example` })
		expect((await exchange(port, twice)).status).toBe(403)
		expect(enclave.state.connections).toBe(0)
		for (const Host of [`127.0.0.1:${port}`, `localhost:${port}`])
			expect((await call(port, ATTEST, { Host })).body).toBe("answered by the enclave")
	})

	it("refuses a POST without a JSON content type, parameters allowed, before reading a body", async () => {
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port)
		const types = [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx"]
		for (const type of types) expect((await bodiless(port, { "Content-Type": type })).status, String(type)).toBe(415)
		expect(enclave.state.connections).toBe(0)
		for (const type of ["application/json; charset=utf-8", "Application/JSON"])
			expect((await call(port, ATTEST, { "Content-Type": type })).body).toBe("answered by the enclave")
	})

	it("refuses a POST from any Origin but the configured one, or none, before reading a body", async () => {
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port)
		const origins = [undefined, "http://localhost:5174", "http://127.0.0.1:5173", `${ORIGIN}/`, "null", "http://rebound.example"]
		for (const Origin of origins) expect((await bodiless(port, { Origin })).status, String(Origin)).toBe(403)
		expect(enclave.state.connections).toBe(0)
	})

	it("serves POST and OPTIONS on /rpc alone", async () => {
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port)
		const lines: [string, number][] = [
			["GET /rpc HTTP/1.1", 405],
			["PUT /rpc HTTP/1.1", 405],
			["DELETE /rpc HTTP/1.1", 405],
			["GET / HTTP/1.1", 404],
			["POST / HTTP/1.1", 404],
			["POST /rpc/ HTTP/1.1", 404],
			["POST /rpc?x=1 HTTP/1.1", 404],
			[`POST http://127.0.0.1:${port}/rpc HTTP/1.1`, 404],
			["OPTIONS / HTTP/1.1", 404],
		]
		for (const [line, status] of lines) expect((await bodiless(port, {}, line)).status, line).toBe(status)
		expect(enclave.state.connections).toBe(0)
	})

	it("grants a preflight for a JSON POST to the configured Origin at a valid Host alone, without credentials", async () => {
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port)
		const asked = {
			"Access-Control-Request-Method": "POST",
			"Access-Control-Request-Headers": "content-type",
			"Content-Type": undefined,
			"Content-Length": undefined,
		}
		const preflight = (headers: Record<string, string | undefined> = {}) =>
			call(port, "", { ...asked, ...headers }, "OPTIONS /rpc HTTP/1.1")
		const granted = await preflight()
		expect(granted.status).toBe(204)
		expect(granted.headers).toMatchObject({
			"access-control-allow-origin": ORIGIN,
			"access-control-allow-methods": "POST",
			"access-control-allow-headers": "content-type",
			vary: "Origin",
		})
		expect(Number(granted.headers["access-control-max-age"])).toBeGreaterThan(0)
		expect(Number(granted.headers["access-control-max-age"])).toBeLessThanOrEqual(600)
		expect(granted.headers["access-control-allow-credentials"]).toBeUndefined()
		const refused = [
			{ Origin: undefined },
			{ Origin: "http://localhost:5174" },
			{ Host: `rebound.example:${port}` },
			{ "Access-Control-Request-Method": undefined },
			{ "Access-Control-Request-Method": "PUT" },
			{ "Access-Control-Request-Headers": "content-type, authorization" },
			// Hardening: no browser repeats this header, but a repeat is refused as a repeated Host is.
			{ "Access-Control-Request-Headers": "content-type\r\nAccess-Control-Request-Headers: authorization" },
			{ "Access-Control-Request-Headers": "content-type\r\nAccess-Control-Request-Headers: content-type" },
		]
		for (const headers of refused) {
			const r = await preflight(headers)
			expect([r.status, r.headers["access-control-allow-origin"]], JSON.stringify(headers)).toEqual([403, undefined])
		}
	})

	it("forwards an allowed POST's payload as the host frames it, and returns the enclave's answer with the page's CORS headers", async () => {
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port)
		for (const payload of [ATTEST, JSON.stringify({ method: "encrypted", payload: "AAAA" })]) {
			enclave.seen.length = 0
			const r = await call(port, payload)
			expect(r).toMatchObject({ status: 200, body: "answered by the enclave" })
			expect(r.headers).toMatchObject({
				"access-control-allow-origin": ORIGIN,
				vary: "Origin",
				"content-type": "application/json",
				"cache-control": "no-store",
			})
			expect(r.headers["access-control-allow-credentials"]).toBeUndefined()
			expect(Buffer.concat(enclave.seen).equals(frame(payload))).toBe(true)
		}
	})

	it("answers a settle request itself where the host would, and forwards an honest one", async () => {
		const { request: honest } = await settleWorld(CORE)
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port, guardOf({ proven: 7n, roots: new Map([[7n, honest.archiveRoot]]) }))
		const settleBody = (params: unknown, pad = "") => jsonStringify({ method: "cosignSettle", params }) + pad
		const elsewhere = { ...honest, core: { ...honest.core, teeRegistry: "0x7e00000000000000000000000000000000000008" } }
		const refused = await call(port, settleBody(elsewhere))
		expect(refused).toMatchObject({ status: 200, body: refusal("REGISTRY_REFUSED") })
		expect(refused.headers["access-control-allow-origin"]).toBe(ORIGIN)
		expect((await call(port, settleBody(honest, " ".repeat(128 * 1024)))).body).toBe(refusal("REQUEST_MALFORMED"))
		expect(enclave.seen).toHaveLength(0)
		expect((await call(port, settleBody(honest))).body).toBe("answered by the enclave")
		expect(Buffer.concat(enclave.seen).equals(settleFrame(honest))).toBe(true)
	})

	it("answers 413 to a body past the frame cap, declared or streamed, before the rest arrives, and forwards one at the cap", async () => {
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port)
		expect((await call(port, "x".repeat(MAX_FRAME_BYTES))).body).toBe("answered by the enclave")
		const declared = await bodiless(port, { "Content-Length": String(MAX_FRAME_BYTES + 1) })
		expect([declared.status, declared.headers["access-control-allow-origin"]]).toEqual([413, ORIGIN])
		const chunk = `${(MAX_FRAME_BYTES + 1).toString(16)}\r\n${"x".repeat(MAX_FRAME_BYTES + 1)}\r\n`
		const streamed = await exchange(port, request(port, chunk, { "Content-Length": undefined, "Transfer-Encoding": "chunked" }))
		expect(streamed.status).toBe(413)
		expect(enclave.state.connections).toBe(1)
	}, 30_000)

	it("answers BUSY past 64 requests in flight, with the page's CORS headers, and answers again once they are done", async () => {
		const { request: honest } = await settleWorld(CORE)
		const g = guardOf({ proven: 7n, roots: new Map([[7n, honest.archiveRoot]]) })
		const held = heldReads(g)
		const enclave = await countingEnclave()
		const { port } = await httpFront(enclave.port, g)
		const settling = request(port, jsonStringify({ method: "cosignSettle", params: honest }))
		const waiting = Array.from({ length: 64 }, () => exchange(port, settling))
		await until(() => held.state.started === 64)
		const busy = await call(port, ATTEST)
		expect([busy.status, busy.body, busy.headers["access-control-allow-origin"]]).toEqual([200, refusal("BUSY"), ORIGIN])
		held.release()
		expect(new Set((await Promise.all(waiting)).map((r) => r.body))).toEqual(new Set(["answered by the enclave"]))
		// A slot frees once its client's close reaches the front, a moment after the client has its answer.
		let answer = refusal("BUSY")
		for (let i = 0; i < 100 && answer === refusal("BUSY"); i++) {
			answer = (await call(port, ATTEST)).body
			if (answer === refusal("BUSY")) await sleep(20)
		}
		expect(answer).toBe("answered by the enclave")
	}, 30_000)
})

// A parent that claims one row in a private registry, starts a signer that releases it, and idles until killed.
const KILLED_PARENT = `
import { renameSync, writeFileSync } from "node:fs"
import { claimPort } from ${JSON.stringify(fileURLToPath(new URL("../../run-isolation/src/ports.ts", import.meta.url)))}
import { startLocalSigner } from ${JSON.stringify(fileURLToPath(new URL("./local-signer.ts", import.meta.url)))}
const [runId, ready] = process.argv.slice(2)
const port = await claimPort(runId, "tee-signer")
const reader = { request: async () => { throw new Error("no chain") } }
const guard = { rollup: "0x00000000000000000000000000000000000a0001", teeRegistries: [], reader }
const release = [{ port, service: "tee-signer", owner: runId }]
const signer = await startLocalSigner(guard, { host: "127.0.0.1", port: 0 }, { release })
writeFileSync(ready + ".tmp", String(signer.pid))
renameSync(ready + ".tmp", ready)
setInterval(() => {}, 1_000)
`

const PROC = existsSync("/proc/self/stat")

/** Whether, within `ms`, no process's command line names `path`; a watched group's launcher carries its registry's. */
async function noneNames(path: string, ms: number): Promise<boolean> {
	const named = () =>
		readdirSync("/proc").some((pid) => {
			if (!/^\d+$/.test(pid)) return false
			try {
				return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(path)
			} catch {
				return false
			}
		})
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (!named()) return true
	return !named()
}

/** The services `runId` holds in the port registry at `registry`. */
const rowsOf = (registry: string, runId: string) =>
	existsSync(registry)
		? readFileSync(registry, "utf8")
				.split("\n")
				.filter((l) => l.split("|")[3]?.trim() === runId)
				.map((l) => l.split("|")[2]?.trim())
		: []

describe("the local signer: the host in front of the enclave child process", () => {
	it("refuses at the enclave's response size, then co-signs an honest request with the attested key", async () => {
		const w = await settleWorld(CORE)
		const other = await settleWorld(CORE, { regAt: 6n })
		const forwarded = { ...other.request, checkpointNumber: 8n }
		const roots = new Map([
			[7n, w.request.archiveRoot],
			[8n, other.request.archiveRoot],
		])
		const signer = await startLocalSigner(guardOf({ proven: 8n, roots }), { port: 0, host: "127.0.0.1" })
		closers.push(signer.close)
		const attestation = JSON.parse(await roundTrip(signer.port, frame(JSON.stringify({ method: "getAttestation" }))))
		const key = attestation.result.userData as { publicKeyX: string; publicKeyY: string }
		const attested = keccak256(Buffer.from(key.publicKeyX.slice(2) + key.publicKeyY.slice(2), "hex")).subarray(12)
		const byHost = await settle(signer.port, { ...w.request, checkpointNumber: 9n })
		const byEnclave = await settle(signer.port, forwarded)
		expect([byHost, byEnclave]).toEqual([refusal("ARCHIVE_UNPROVEN"), refusal("S2_SIGNER_UNREGISTERED")])
		const cosigned = SettleV2Schema.parse(JSON.parse(await settle(signer.port, w.request)).result)
		const digest = Buffer32.fromString(cosignExitDigestV2(await checkSettle(w.request)))
		expect(recoverAddress(digest, Signature.fromString(cosigned.signature)).toBuffer().equals(attested)).toBe(true)
	}, 60_000)

	// Fails if the client and the enclave disagree on the checkpoint an answer names: a retry over a newer archive must
	// be co-signed at that checkpoint and taken, and a repeat of the first must still read as the first.
	it("co-signs one exit at checkpoint 7, then over 8's archive, then at 7 again, and the client takes each", async () => {
		const w = await settleWorld(CORE)
		const next = await nextCheckpoint(w)
		const roots = new Map([
			[7n, w.request.archiveRoot],
			[8n, next.archiveRoot],
		])
		const signer = await startLocalSigner(guardOf({ proven: 8n, roots }), LOOPBACK)
		closers.push(signer.close)
		const asked = [w.request, next, w.request]
		const client = policyExitCosigner(
			(text) => roundTrip(signer.port, frame(text)),
			async () => asked.shift() as SettleRequestV2,
		)
		const ticket: ExitTicket = {
			kind: "public",
			token: CORE.token,
			payee: `0x${"0b".repeat(20)}`,
			amount: 1n,
			l2TxHash: w.t.txHash.toString() as Hex,
			messageIndexInTx: w.request.indexInTx,
		}
		const pin = { number: 0x20n, hash: FINALIZED.hash }
		const [first, newer, again] = [
			await client.cosignTicket(ticket, pin),
			await client.cosignTicket(ticket, pin),
			await client.cosignTicket(ticket, pin),
		]
		expect([first.checkpointNumber, newer.checkpointNumber, again.checkpointNumber]).toEqual([7n, 8n, 7n])
		expect(newer.signature).not.toBe(first.signature)
		expect(again).toEqual(first)
	}, 60_000)

	it("closes once, however often asked, with a client connected that sends nothing, and leaves no enclave process", async () => {
		const signer = await startLocalSigner(guardOf({ proven: 7n, roots: new Map() }), LOOPBACK)
		closers.push(signer.close)
		expect(signer).not.toHaveProperty("httpUrl")
		const idle = net.connect(signer.port, "127.0.0.1")
		await once(idle, "connect")
		closers.push(() => idle.destroy())
		const first = signer.close()
		expect(signer.close()).toBe(first)
		const closed = await Promise.race([first.then(() => true), sleep(5_000).then(() => false)])
		expect(closed).toBe(true)
		expect(() => process.kill(-signer.pid, 0)).toThrow()
		await signer.close()
	}, 60_000)

	it.skipIf(!PROC)(
		"frees the port rows it was given once the process that started it dies by SIGKILL, and leaves no enclave",
		async () => {
			const scratch = join(homedir(), ".cache/pp/bridge-core-tests")
			mkdirSync(scratch, { recursive: true })
			const run = mkdtempSync(join(scratch, "signer-sigkill-"))
			// Runs last. A launcher still alive may yet release into the registry under `run`, which makes `run` again: so
			// `run` goes only once no process names it.
			closers.push(async () => {
				if (!(await noneNames(run, 20_000))) throw new Error(`a process still names ${run}; left in place`)
				rmSync(run, { recursive: true, force: true })
			})
			const [registry, ready, script] = ["ports.md", "ready", "parent.ts"].map((f) => join(run, f)) as [string, string, string]
			writeFileSync(script, KILLED_PARENT)
			const runId = `local-signer-sigkill-${process.pid}`
			const parent = spawn(process.execPath, ["--no-env-file", script, runId, ready], {
				env: { ...process.env, PP_PORTS_REGISTRY: registry },
				stdio: "ignore",
			})
			const exited = once(parent, "exit")
			// A no-op once it has exited: the handle is gone, so no signal reaches a recycled pid.
			closers.push(async () => {
				parent.kill("SIGKILL")
				await exited
			})
			await until(() => existsSync(ready) || parent.exitCode !== null || parent.signalCode !== null)
			expect(existsSync(ready)).toBe(true)
			// Signalled only while seen alive: a group seen gone may already be someone else's number.
			let live: number | undefined = Number(readFileSync(ready, "utf8"))
			const pgid = live
			closers.push(async () => {
				if (live === undefined) return
				signalGroup(live, "SIGKILL")
				await groupGone(live, 5_000)
			})
			expect(rowsOf(registry, runId)).toEqual(["tee-signer"])
			parent.kill("SIGKILL")
			expect(await groupGone(pgid, 15_000)).toBe(true)
			live = undefined
			expect(rowsOf(registry, runId)).toEqual([])
		},
		60_000,
	)

	it("serves the same enclave through an HTTP front when asked, and closes both fronts, then the enclave", async () => {
		const signer = await startLocalSigner(guardOf({ proven: 7n, roots: new Map() }), LOOPBACK, {
			http: { port: 0, origin: ORIGIN },
		})
		closers.push(signer.close)
		const httpPort = Number(new URL(signer.httpUrl ?? "").port)
		const byHttp = await call(httpPort, ATTEST)
		expect(byHttp.headers["access-control-allow-origin"]).toBe(ORIGIN)
		const byTcp = JSON.parse(await roundTrip(signer.port, frame(ATTEST)))
		expect(JSON.parse(byHttp.body)).toMatchObject({ ok: true, result: { userData: byTcp.result.userData } })
		const idle = net.connect(httpPort, "127.0.0.1")
		await once(idle, "connect")
		closers.push(() => idle.destroy())
		const first = signer.close()
		expect(signer.close()).toBe(first)
		expect(await Promise.race([first.then(() => true), sleep(5_000).then(() => false)])).toBe(true)
		expect([await connects(signer.port, "127.0.0.1"), await connects(httpPort, "127.0.0.1")]).toEqual([false, false])
		expect(() => process.kill(-signer.pid, 0)).toThrow()
	}, 60_000)
})
