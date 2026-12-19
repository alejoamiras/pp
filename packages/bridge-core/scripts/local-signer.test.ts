import { once } from "node:events"
import * as net from "node:net"
import { PassThrough } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { recoverAddress } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { SettleRequestV2 } from "@pp/tee-policy/policy-signer"
import { SYNTHETIC_CORE as CORE, settleWorld } from "@pp/tee-policy/fixtures/synthetic"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { checkSettle, cosignExitDigestV2 } from "@pp/tee-policy/settle"
import { decodeFunctionData, encodeFunctionResult, type Hex } from "viem"
import { afterEach, describe, expect, it } from "vitest"
import { ROLLUP_READS } from "../src/client/exits-chain"
import { type ArchiveGuard, guardSettle, type HostRefusal, listeningPort, startHost, startLocalSigner } from "./local-signer"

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
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close()
})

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

	it("closes once, however often asked, with a client connected that sends nothing, and leaves no enclave process", async () => {
		const signer = await startLocalSigner(guardOf({ proven: 7n, roots: new Map() }), LOOPBACK)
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
})
