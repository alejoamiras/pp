// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/rpc.test.ts.
// Changed: Jest to Vitest; file name, imports and formatting; the portal-link and disclosed-domain cases are dropped
// with the signing methods, and deny-all and malformed-request cases take their place; every error is a code; cases
// added for the connection bound, the slot held until answer, the per-connection deadline, method size caps and log
// hygiene.

import { jsonStringify } from "@aztec-labs/foundation/json-rpc"

import { once } from "node:events"
import * as net from "node:net"

import { afterEach, describe, expect, it, vi } from "vitest"

import { AttestationDataSchema } from "./attestation/attestation-data"
import { ENCRYPTED_OUTER_METHOD } from "./codec"
import { sealRequest } from "./encryption"
import { FrameReader, MAX_MESSAGE_SIZE, frame } from "./framing"
import { type EnclaveDispatcher, EnclaveSession, type ServerLimits, logEnclaveError, processFrame, startRpcServer } from "./rpc"
import { createEnclaveKeyMaterial } from "./worker-data"

const unused = () => Promise.reject(new Error("unused"))
const UNUSED_SIGNER = { cosignSettle: unused, signValidity: unused }

// Sends raw bytes to a real loopback server and returns the parsed response frame.
function roundTrip(port: number, bytes: Buffer): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const reader = new FrameReader()
		const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
		client.on("data", (chunk) => {
			const frames = reader.push(chunk)
			if (frames.length > 0) {
				client.end()
				resolve(JSON.parse(frames[0]!.toString("utf8")))
			}
		})
		client.on("error", reject)
	})
}

describe("startRpcServer framing robustness", () => {
	let server: net.Server | undefined

	afterEach(() => {
		server?.close()
		server = undefined
	})

	async function listen(dispatcher: EnclaveDispatcher, limits?: ServerLimits, onError?: (err: unknown) => void): Promise<number> {
		server = startRpcServer((payload) => processFrame(dispatcher, payload), { port: 0, host: "127.0.0.1" }, onError, limits)
		await new Promise<void>((resolve) => server!.once("listening", resolve))
		return (server!.address() as net.AddressInfo).port
	}

	it("replies with a short error instead of crashing when the response overflows the frame cap", async () => {
		// A result just over MAX_MESSAGE_SIZE overflows the cap, so `frame(response)` throws inside `handleFrame`.
		const oversized = "x".repeat(MAX_MESSAGE_SIZE + 1024)
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
			isSealedAllowed: () => true,
			handle: () => Promise.resolve(oversized),
			openEncryptedPayload: () => Promise.reject(new Error("unused")),
		}
		const port = await listen(dispatcher)
		const res = await roundTrip(port, frame(JSON.stringify({ method: "getAttestation" })))
		expect(res).toEqual({ ok: false, error: "UNAVAILABLE" })
	})

	it("answers a frame header over the size cap with an error before reading its body", async () => {
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
			isSealedAllowed: () => true,
			handle: () => Promise.reject(new Error("unused")),
			openEncryptedPayload: () => Promise.reject(new Error("unused")),
		}
		const port = await listen({ ...dispatcher, handle: () => Promise.resolve("served") }, { maxConnections: 1, deadlineMs: 10_000 })
		const header = Buffer.alloc(4)
		header.writeUInt32BE(MAX_MESSAGE_SIZE + 1, 0)
		expect(await roundTrip(port, header)).toEqual({ ok: false, error: "REQUEST_MALFORMED" })
		expect(await served(port)).toEqual({ ok: true, result: "served" })
	})

	it("answers a connection past the cap BUSY, closes an idle one, then serves again", async () => {
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
			isSealedAllowed: () => true,
			handle: () => Promise.resolve("served"),
			openEncryptedPayload: () => Promise.reject(new Error("unused")),
		}
		const port = await listen(dispatcher, { maxConnections: 2, deadlineMs: 300 })
		const idle = await Promise.all(
			[0, 1].map(
				() =>
					new Promise<net.Socket>((resolve) => {
						const socket = net.connect(port, "127.0.0.1", () => resolve(socket))
					}),
			),
		)
		const closed = idle.map((socket) => new Promise((resolve) => socket.once("close", resolve)))
		expect(await roundTrip(port, frame(JSON.stringify({ method: "getAttestation" })))).toEqual({ ok: false, error: "BUSY" })
		await Promise.all(closed)
		expect(await roundTrip(port, frame(JSON.stringify({ method: "getAttestation" })))).toEqual({ ok: true, result: "served" })
	})

	it("holds a connection's slot until its request is answered, though its client has gone", async () => {
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let calls = 0
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
			isSealedAllowed: () => true,
			handle: async () => {
				if (++calls === 1) await gate
				return "served"
			},
			openEncryptedPayload: () => Promise.reject(new Error("unused")),
		}
		const port = await listen(dispatcher, { maxConnections: 1, deadlineMs: 10_000 })
		const request = frame(JSON.stringify({ method: "getAttestation" }))
		await new Promise<void>((resolve) => {
			const client = net.connect(port, "127.0.0.1", () =>
				client.write(request, () => {
					client.destroy()
					resolve()
				}),
			)
		})
		for (let i = 0; i < 500 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10))
		expect(await roundTrip(port, request)).toEqual({ ok: false, error: "BUSY" })
		release()
		let answer: unknown = { ok: false, error: "BUSY" }
		for (let i = 0; i < 100 && (answer as { ok: boolean }).ok === false; i++) answer = await roundTrip(port, request)
		expect(answer).toEqual({ ok: true, result: "served" })
	})

	/** The first answer that is not `BUSY`, asked again every 10 ms for at most 2 s. */
	async function served(port: number): Promise<unknown> {
		const request = frame(JSON.stringify({ method: "getAttestation" }))
		let answer: unknown
		for (let i = 0; i < 200; i++) {
			answer = await roundTrip(port, request)
			if ((answer as { error?: string }).error !== "BUSY") return answer
			await new Promise((r) => setTimeout(r, 10))
		}
		return answer
	}

	const SERVING: EnclaveDispatcher = {
		isPlaintextAllowed: () => true,
		isSealedAllowed: () => true,
		handle: () => Promise.resolve("served"),
		openEncryptedPayload: () => Promise.reject(new Error("unused")),
	}

	it("keeps serving after clients reset connections it refused BUSY", async () => {
		const port = await listen(SERVING, { maxConnections: 1, deadlineMs: 10_000 })
		const holder = net.connect(port, "127.0.0.1")
		await once(holder, "connect")
		for (let i = 0; i < 20; i++) {
			const refused = net.connect(port, "127.0.0.1", () => refused.resetAndDestroy())
			await once(refused, "close")
		}
		holder.destroy()
		expect(await served(port)).toEqual({ ok: true, result: "served" })
	})

	it("closes a connection by its deadline while it drips a frame, and once its answer is flushed though it keeps its end open", async () => {
		const port = await listen(SERVING, { maxConnections: 1, deadlineMs: 300 })
		const drip = net.connect(port, "127.0.0.1")
		drip.on("error", () => {})
		await once(drip, "connect")
		const dripping = setInterval(() => drip.writable && drip.write(Buffer.from([0])), 50)
		await new Promise((resolve) => drip.once("close", resolve))
		clearInterval(dripping)
		// Half-open: the client keeps its end open after the server's, and the server closes its own once the answer is out.
		const lingering = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () =>
			lingering.write(frame(JSON.stringify({ method: "getAttestation" }))),
		)
		const answer: Buffer[] = []
		lingering.on("error", () => {}).on("data", (chunk: Buffer) => answer.push(chunk))
		await once(lingering, "end")
		expect(Buffer.concat(answer).length).toBe(4 + 512)
		// Asked well before the deadline, which would otherwise be what frees the slot.
		const getAttestation = frame(JSON.stringify({ method: "getAttestation" }))
		let next = await roundTrip(port, getAttestation)
		for (let i = 0; i < 10 && (next as { error?: string }).error === "BUSY"; i++) {
			await new Promise((r) => setTimeout(r, 10))
			next = await roundTrip(port, getAttestation)
		}
		expect(next).toEqual({ ok: true, result: "served" })
		lingering.destroy()
	})

	it("reports no error when a connection closes before its answer", async () => {
		const errors: unknown[] = []
		let answer: ((result: string) => void) | undefined
		const slow: EnclaveDispatcher = {
			...SERVING,
			handle: () =>
				new Promise((resolve) => {
					answer = resolve
				}),
		}
		const port = await listen(slow, undefined, (err) => errors.push(err))
		const client = net.connect(port, "127.0.0.1", () => client.write(frame(JSON.stringify({ method: "getAttestation" }))))
		client.on("error", () => {})
		while (!answer) await new Promise((r) => setTimeout(r, 10))
		client.destroy()
		await new Promise((r) => setTimeout(r, 100))
		answer("served")
		await new Promise((r) => setTimeout(r, 100))
		expect(errors).toEqual([])
	})

	it("takes a plaintext getAttestation at its cap, and refuses one a byte over before handling it", async () => {
		let handled = 0
		const counting: EnclaveDispatcher = {
			...SERVING,
			handle: () => {
				handled++
				return Promise.resolve("served")
			},
		}
		const body = JSON.stringify({ method: "getAttestation" })
		const sized = (bytes: number) => Buffer.from(body + " ".repeat(bytes - body.length))
		expect(JSON.parse(await processFrame(counting, sized(1024)))).toEqual({ ok: true, result: "served" })
		expect(JSON.parse(await processFrame(counting, sized(1025)))).toEqual({ ok: false, error: "REQUEST_MALFORMED" })
		expect(handled).toBe(1)
	})

	it("logs an enclave fault as its stage and class name, never its message or stack", () => {
		const lines: unknown[][] = []
		const error = vi.spyOn(console, "error").mockImplementation((...args) => void lines.push(args))
		try {
			const canary = "canary-in-a-fault"
			logEnclaveError("handle", Object.assign(new Error(canary), { stack: canary }))
			logEnclaveError("handle", Object.assign(new TypeError("x"), { name: canary }))
			logEnclaveError("handle", new TypeError(canary))
		} finally {
			error.mockRestore()
		}
		expect(lines).toEqual([
			["[oxide-tee enclave] handle error: Error"],
			["[oxide-tee enclave] handle error: Error"],
			["[oxide-tee enclave] handle error: TypeError"],
		])
	})

	it("round-trips a normal small response", async () => {
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
			isSealedAllowed: () => true,
			handle: () => Promise.resolve({ hello: "world" }),
			openEncryptedPayload: () => Promise.reject(new Error("unused")),
		}
		const port = await listen(dispatcher)
		const res = await roundTrip(port, frame(JSON.stringify({ method: "getAttestation" })))
		expect(res).toEqual({ ok: true, result: { hello: "world" } })
	})
})

describe("EnclaveSession deny-all method table", () => {
	const STUB_ATTESTATION_PROVIDER = {
		attest: (userData: Buffer) => Promise.resolve(Buffer.concat([Buffer.from("stub-attestation:"), userData])),
	}

	// Oxide's signing methods, an arbitrary name, and names an own-key lookup must not mistake for methods.
	const REFUSED = [
		"signTokenOperation",
		"signWithdrawalFinalization",
		"signFrozenNotesRefundFinalization",
		"signFrozenDepositsRefundFinalization",
		"signUnprocessedDepositRefundFinalization",
		"noSuchMethod",
		"constructor",
		"__proto__",
	]

	async function newSession() {
		const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER)
		return { session: new EnclaveSession(material, UNUSED_SIGNER), material }
	}

	async function plaintext(session: EnclaveDispatcher, request: object) {
		return JSON.parse(await processFrame(session, Buffer.from(jsonStringify(request), "utf8")))
	}

	// Runs one sealed request through the full dispatch path and returns the decrypted inner response.
	async function sealed(session: EnclaveSession, material: Awaited<ReturnType<typeof createEnclaveKeyMaterial>>, request: object) {
		const seal = await sealRequest(material.encryptionKeypair.publicKey, Buffer.from(jsonStringify(request), "utf8"))
		const body = jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: seal.wirePayload.toString("base64") })
		const outer = JSON.parse(await processFrame(session, Buffer.from(body, "utf8")))
		expect(outer).toEqual({ ok: true, ciphertext: expect.any(String) })
		return JSON.parse((await seal.openResponse(Buffer.from(outer.ciphertext, "base64"))).toString("utf8"))
	}

	it.each(REFUSED)("refuses %s in plaintext", async (method) => {
		const { session } = await newSession()
		expect(await plaintext(session, { method, params: {} })).toEqual({ ok: false, error: "METHOD_REFUSED" })
	})

	it.each(REFUSED)("refuses %s sealed", async (method) => {
		const { session, material } = await newSession()
		expect(await sealed(session, material, { method, params: {} })).toEqual({ ok: false, error: "METHOD_REFUSED" })
	})

	it.each([
		["text that is not JSON", "{", "REQUEST_MALFORMED"],
		["JSON that is not an object", "null", "REQUEST_MALFORMED"],
		["an array", "[]", "REQUEST_MALFORMED"],
		["an encrypted envelope without a payload", '{"method":"encrypted"}', "METHOD_REFUSED"],
		["a payload too short to hold the sender key", '{"method":"encrypted","payload":"AAAA"}', "REQUEST_MALFORMED"],
		[
			"a sender key that is not a point",
			`{"method":"encrypted","payload":"${Buffer.alloc(80, 4).toString("base64")}"}`,
			"REQUEST_MALFORMED",
		],
	])("answers %s with an error response", async (_, body, error) => {
		const { session } = await newSession()
		expect(JSON.parse(await processFrame(session, Buffer.from(body)))).toEqual({ ok: false, error })
	})

	it("refuses an encrypted request inside an encrypted one, and getAttestation with params", async () => {
		const { session, material } = await newSession()
		const inner = await sealRequest(material.encryptionKeypair.publicKey, Buffer.from('{"method":"getAttestation"}'))
		const nested = { method: ENCRYPTED_OUTER_METHOD, payload: inner.wirePayload.toString("base64") }
		expect(await sealed(session, material, nested)).toEqual({ ok: false, error: "METHOD_REFUSED" })
		for (const res of [
			await plaintext(session, { method: "getAttestation", params: {} }),
			await sealed(session, material, { method: "getAttestation", params: {} }),
		])
			expect(res).toEqual({ ok: false, error: "REQUEST_MALFORMED" })
	})

	it("refuses a method in plaintext that the dispatcher keeps to sealed requests", async () => {
		const { session } = await newSession()
		const sealedOnly: EnclaveDispatcher = {
			isPlaintextAllowed: () => false,
			isSealedAllowed: () => true,
			handle: (method, params) => session.handle(method, params),
			openEncryptedPayload: (payload) => session.openEncryptedPayload(payload),
		}
		expect(await plaintext(sealedOnly, { method: "getAttestation" })).toEqual({ ok: false, error: "METHOD_REFUSED" })
	})

	it("refuses a sealed getAttestation over its cap", async () => {
		const { session, material } = await newSession()
		const seal = await sealRequest(material.encryptionKeypair.publicKey, Buffer.from(`{"method":"getAttestation"}${" ".repeat(1024)}`))
		const body = jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: seal.wirePayload.toString("base64") })
		const outer = JSON.parse(await processFrame(session, Buffer.from(body, "utf8")))
		const inner = JSON.parse((await seal.openResponse(Buffer.from(outer.ciphertext, "base64"))).toString("utf8"))
		expect(inner).toEqual({ ok: false, error: "REQUEST_MALFORMED" })
	})

	it("answers getAttestation in plaintext and sealed", async () => {
		const { session, material } = await newSession()
		for (const res of [
			await plaintext(session, { method: "getAttestation" }),
			await sealed(session, material, { method: "getAttestation" }),
		]) {
			expect(res.ok).toBe(true)
			expect(await AttestationDataSchema.parseAsync(res.result)).toEqual(material.attestation)
		}
	})
})
