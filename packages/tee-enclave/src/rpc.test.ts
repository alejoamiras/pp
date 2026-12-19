// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/rpc.test.ts.
// Changed: Jest to Vitest; file name, imports and formatting; the portal-link and disclosed-domain cases are dropped
// with the signing methods, and deny-all and malformed-request cases take their place.

import { jsonStringify } from "@aztec-labs/foundation/json-rpc"

import * as net from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { AttestationDataSchema } from "./attestation/attestation-data"
import { ENCRYPTED_OUTER_METHOD } from "./codec"
import { sealRequest } from "./encryption"
import { FrameReader, MAX_MESSAGE_SIZE, frame } from "./framing"
import { type EnclaveDispatcher, EnclaveSession, processFrame, startRpcServer } from "./rpc"
import { SignatureBudget } from "./signature-budget"
import { createEnclaveKeyMaterial } from "./worker-data"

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

	async function listen(dispatcher: EnclaveDispatcher): Promise<number> {
		server = startRpcServer((payload) => processFrame(dispatcher, payload), { port: 0, host: "127.0.0.1" })
		await new Promise<void>((resolve) => server!.once("listening", resolve))
		return (server!.address() as net.AddressInfo).port
	}

	it("replies with a short error instead of crashing when the response overflows the frame cap", async () => {
		// A result just over MAX_MESSAGE_SIZE overflows the cap, so `frame(response)` throws inside `handleFrame`.
		const oversized = "x".repeat(MAX_MESSAGE_SIZE + 1024)
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
			handle: () => Promise.resolve(oversized),
			openEncryptedPayload: () => Promise.reject(new Error("unused")),
		}
		const port = await listen(dispatcher)
		const res = await roundTrip(port, frame(JSON.stringify({ method: "getAttestation" })))
		expect(res).toEqual({ ok: false, error: "response too large" })
	})

	it("answers a frame header over the size cap with an error before reading its body", async () => {
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
			handle: () => Promise.reject(new Error("unused")),
			openEncryptedPayload: () => Promise.reject(new Error("unused")),
		}
		const port = await listen(dispatcher)
		const header = Buffer.alloc(4)
		header.writeUInt32BE(MAX_MESSAGE_SIZE + 1, 0)
		expect(await roundTrip(port, header)).toEqual({
			ok: false,
			error: `message too large: ${MAX_MESSAGE_SIZE + 1} > ${MAX_MESSAGE_SIZE}`,
		})
	})

	it("round-trips a normal small response", async () => {
		const dispatcher: EnclaveDispatcher = {
			isPlaintextAllowed: () => true,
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
		return { session: new EnclaveSession(material, new SignatureBudget(10)), material }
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
		expect(await plaintext(session, { method, params: {} })).toEqual({ ok: false, error: `Unknown RPC method: ${method}` })
	})

	it.each(REFUSED)("refuses %s sealed", async (method) => {
		const { session, material } = await newSession()
		expect(await sealed(session, material, { method, params: {} })).toEqual({
			ok: false,
			error: `Unknown RPC method: ${method}`,
		})
	})

	it.each([
		["text that is not JSON", "{", undefined],
		["JSON that is not an object", "null", undefined],
		["an array", "[]", undefined],
		["an encrypted envelope without a payload", '{"method":"encrypted"}', "Unknown RPC method: encrypted"],
		["a payload too short to hold the sender key", '{"method":"encrypted","payload":"AAAA"}', "encrypted payload too short"],
		["a sender key that is not a point", `{"method":"encrypted","payload":"${Buffer.alloc(80, 4).toString("base64")}"}`, undefined],
	])("answers %s with an error response", async (_, body, error) => {
		const { session } = await newSession()
		expect(JSON.parse(await processFrame(session, Buffer.from(body)))).toEqual({ ok: false, error: error ?? expect.any(String) })
	})

	it("refuses an encrypted request inside an encrypted one, and getAttestation with params", async () => {
		const { session, material } = await newSession()
		const inner = await sealRequest(material.encryptionKeypair.publicKey, Buffer.from('{"method":"getAttestation"}'))
		const nested = { method: ENCRYPTED_OUTER_METHOD, payload: inner.wirePayload.toString("base64") }
		expect(await sealed(session, material, nested)).toEqual({ ok: false, error: "encrypted-in-encrypted requests are not allowed" })
		for (const res of [
			await plaintext(session, { method: "getAttestation", params: {} }),
			await sealed(session, material, { method: "getAttestation", params: {} }),
		])
			expect(res).toEqual({ ok: false, error: expect.any(String) })
	})

	it("refuses a method in plaintext that the dispatcher keeps to sealed requests", async () => {
		const { session } = await newSession()
		const sealedOnly: EnclaveDispatcher = {
			isPlaintextAllowed: () => false,
			handle: (method, params) => session.handle(method, params),
			openEncryptedPayload: (payload) => session.openEncryptedPayload(payload),
		}
		expect(await plaintext(sealedOnly, { method: "getAttestation" })).toEqual({
			ok: false,
			error: "method not allowed in plaintext: getAttestation",
		})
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
