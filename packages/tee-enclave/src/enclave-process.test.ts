import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { keccak256 } from "@aztec-labs/foundation/crypto/keccak"
import { recoverAddress } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { SYNTHETIC_CORE as CORE, nextCheckpoint, settleWorld } from "@pp/tee-policy/fixtures/synthetic"
import { SettleV2Schema } from "@pp/tee-policy/requests"
import { checkSettle, cosignExitDigestV2 } from "@pp/tee-policy/settle"

import { type ChildProcess, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import * as net from "node:net"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { AttestationDataSchema } from "./attestation/attestation-data"
import { SETTLE_REFUSALS } from "@pp/tee-policy/refusals"
import { validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { openResponse, sealRequest } from "@pp/tee-seal"

import { ENCRYPTED_OUTER_METHOD, RESPONSE_FLOOR_BYTES, RPC_ERRORS, SEALED_RESPONSE_FLOOR_BYTES } from "./codec"
import { MAX_DIGESTS_PER_NULLIFIER } from "./cosigner"
import { FrameReader, frame } from "./framing"
import { SignedValidityV1Schema } from "./policy-signer"
import { type StubShape, stubValidityRequest } from "./testing/stub-validity"

const ENTRY = fileURLToPath(new URL("./testing/mock-enclave.ts", import.meta.url))

/** One request frame to the enclave on `port`, and its response frame's text. */
function roundTrip(port: number, bytes: Buffer): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FrameReader()
		const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
		client.on("data", (chunk) => {
			const frames = reader.push(chunk)
			if (frames.length > 0) {
				client.end()
				resolve(frames[0]!.toString("utf8"))
			}
		})
		client.on("error", reject)
	})
}

const call = (port: number, method: string, params?: unknown) => roundTrip(port, frame(jsonStringify({ method, params })))

/** As `roundTrip`, but `undefined` when the enclave closes the connection without answering. */
function roundTripOrClosed(port: number, bytes: Buffer): Promise<string | undefined> {
	return new Promise((resolve) => {
		const reader = new FrameReader()
		const client = net.connect(port, "127.0.0.1", () => client.write(bytes))
		client.on("data", (chunk) => {
			const frames = reader.push(chunk)
			if (frames.length > 0) {
				client.end()
				resolve(frames[0]!.toString("utf8"))
			}
		})
		client.on("close", () => resolve(undefined))
		client.on("error", () => resolve(undefined))
	})
}

const callOrClosed = (port: number, method: string, params?: unknown) => roundTripOrClosed(port, frame(jsonStringify({ method, params })))

/**
 * A client of the enclave on `port` that seals each call with `@pp/tee-seal`, the wallet's sealer, to the encryption key
 * the enclave attests. A call resolves the opened answer, or `undefined` when the enclave closes without answering.
 */
async function sealedClient(port: number) {
	const { userData } = await AttestationDataSchema.parseAsync(JSON.parse(await call(port, "getAttestation")).result)
	const point = { x: new Uint8Array(userData.encPubKeyX.toBuffer()), y: new Uint8Array(userData.encPubKeyY.toBuffer()) }
	const signer = keccak256(Buffer.concat([userData.publicKeyX.toBuffer(), userData.publicKeyY.toBuffer()])).subarray(12)
	const callSealed = async (method: string, params?: unknown) => {
		const { payload, responseKey } = await sealRequest(point, new TextEncoder().encode(jsonStringify({ method, params })))
		const outer = jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: Buffer.from(payload).toString("base64") })
		const answer = await roundTripOrClosed(port, frame(outer))
		if (answer === undefined) return undefined
		const ciphertext = new Uint8Array(Buffer.from(JSON.parse(answer).ciphertext, "base64"))
		return Buffer.from(await openResponse(responseKey, ciphertext)).toString()
	}
	return { signer, callSealed }
}

/** Every enclave this file spawns, reaped at its end whether or not it ever listened. */
const spawned = new Set<ChildProcess>()

afterAll(() => {
	for (const child of spawned) {
		if (child.exitCode === null && child.signalCode === null && child.pid) process.kill(-child.pid, "SIGKILL")
	}
})

/**
 * The enclave as a child process in its own process group, on a port the OS picks; everything it writes is kept.
 * Teardown kills that group only.
 */
async function startEnclave(env: Record<string, string> = {}): Promise<{ child: ChildProcess; port: number; output: () => string }> {
	const child = spawn(process.execPath, [ENTRY], {
		detached: true,
		env: { ...process.env, ...env, OXIDE_TEE_LISTEN_PORT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	})
	spawned.add(child)
	let output = ""
	const port = await new Promise<number>((resolve, reject) => {
		const take = (chunk: Buffer) => {
			output += chunk.toString("utf8")
			const listening = /listening on 127\.0\.0\.1:(\d+)\r?\n/.exec(output)
			if (listening) resolve(Number(listening[1]))
		}
		child.stdout!.on("data", take)
		child.stderr!.on("data", take)
		child.once("exit", (code) => reject(new Error(`enclave exited ${code}: ${output}`)))
	})
	return { child, port, output: () => output }
}

describe("the enclave as a child process", () => {
	let enclave: Awaited<ReturnType<typeof startEnclave>>

	beforeAll(async () => {
		enclave = await startEnclave()
	}, 60_000)

	it("signs with the attested key, and one exit asked on two workers at once signs once", async () => {
		const { userData } = await AttestationDataSchema.parseAsync(JSON.parse(await call(enclave.port, "getAttestation")).result)
		const attested = keccak256(Buffer.concat([userData.publicKeyX.toBuffer(), userData.publicKeyY.toBuffer()])).subarray(12)
		const w = await settleWorld(CORE)
		const requests = [w.request, await nextCheckpoint(w)]
		// In flight together, the two go to the two idle workers; each would sign its own checkpoint without one memo.
		const answers = await Promise.all(requests.map((r) => call(enclave.port, "cosignSettle", r)))
		expect(answers[1]).toBe(answers[0])
		const settle = SettleV2Schema.parse(JSON.parse(answers[0]!).result)
		// Whichever reached the main thread first was signed; its checkpoint says which archive that was.
		const signed = requests.find((r) => r.checkpointNumber === settle.checkpointNumber)!
		const digest = Buffer32.fromString(cosignExitDigestV2(await checkSettle(signed)))
		expect(recoverAddress(digest, Signature.fromString(settle.signature)).toBuffer().equals(attested)).toBe(true)
	}, 60_000)

	it("never writes or answers a byte of a request, and answers each bad one with a code of one size", async () => {
		const canary = `canary${randomBytes(8).toString("hex")}`
		const { request } = await settleWorld(CORE)
		const bad = [
			frame(`{"method":"cosignSettle","params":"${canary}`),
			frame(jsonStringify({ method: canary })),
			frame(jsonStringify({ method: "cosignSettle", params: { ...request, core: { ...request.core, hub: canary } } })),
			frame(jsonStringify({ method: "cosignSettle", params: { ...request, archiveRoot: `0x${canary}` } })),
			frame(jsonStringify({ method: "getAttestation", params: canary })),
			frame(jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: Buffer.from(canary.repeat(8)).toString("base64") })),
		]
		for (const bytes of bad) {
			const answer = await roundTrip(enclave.port, bytes)
			expect(answer).toHaveLength(RESPONSE_FLOOR_BYTES)
			const response = JSON.parse(answer)
			expect(response).toEqual({ ok: false, error: response.error })
			expect([...RPC_ERRORS, ...SETTLE_REFUSALS]).toContain(response.error)
			expect(answer).not.toContain(canary)
		}
		expect(enclave.output()).not.toContain(canary)
	}, 60_000)
})

describe("an enclave whose key may sign once", () => {
	it("signs one exit, then ends the process at the next instead of signing it", async () => {
		const enclave = await startEnclave({ PP_TEE_MOCK_SIGNATURE_LIMIT: "1" })
		const { child } = enclave
		// `close` follows the last of its output, so the log line below is in by then.
		const closed = new Promise<number | null>((resolve) => child.once("close", resolve))
		const [first, second] = await Promise.all([settleWorld(CORE), settleWorld(CORE)])
		expect(SettleV2Schema.parse(JSON.parse(await call(enclave.port, "cosignSettle", first.request)).result)).toBeDefined()
		const answer = await callOrClosed(enclave.port, "cosignSettle", second.request)
		expect(await closed).toBe(1)
		expect(enclave.output()).toContain("signature budget exhausted")
		// No answer, or a refusal: never a signature.
		expect(answer === undefined ? undefined : JSON.parse(answer).result).toBeUndefined()
	}, 60_000)
})

describe("signValidity in an enclave under the stand-in policy", () => {
	let enclave: Awaited<ReturnType<typeof startEnclave>>
	let client: Awaited<ReturnType<typeof sealedClient>>

	beforeAll(async () => {
		enclave = await startEnclave({ PP_TEE_MOCK_STUB_POLICY: "1" })
		client = await sealedClient(enclave.port)
	}, 60_000)

	const ask = async (shape: StubShape) => (await client.callSealed("signValidity", await stubValidityRequest(shape)))!

	it("signs a request the wallet sealed, with the attested key, over the body it answers", async () => {
		const answer = await ask({ nullifiers: [5n], outputs: [6n], exits: 1 })
		expect(answer).toHaveLength(SEALED_RESPONSE_FLOOR_BYTES)
		const { signer, signature, ...body } = SignedValidityV1Schema.parse(JSON.parse(answer).result)
		expect(signer).toBe(`0x${client.signer.toString("hex")}`)
		const recovered = recoverAddress(Buffer32.fromString(validityDigestV1(body)), Signature.fromString(signature))
		expect(recovered.toBuffer().equals(client.signer)).toBe(true)
	}, 60_000)

	it("signs one nullifier's cap of bodies and no more when more are asked on two workers at once", async () => {
		const shapes = Array.from({ length: MAX_DIGESTS_PER_NULLIFIER + 4 }, (_, i) => ({ nullifiers: [77n], outputs: [BigInt(i)] }))
		const answers = await Promise.all([...shapes, shapes[0]!].map(ask))
		const signed = answers.filter((a) => JSON.parse(a).ok)
		expect(new Set(signed.map((a) => JSON.parse(a).result.signature)).size).toBe(MAX_DIGESTS_PER_NULLIFIER)
		expect(answers.filter((a) => JSON.parse(a).error === "CAP_REACHED")).toHaveLength(answers.length - signed.length)
	}, 60_000)
})

describe("an enclave under the stand-in policy whose key may sign its cap and one more", () => {
	it("answers a cap hit and an exhausted budget apart, and writes or answers no byte of the request", async () => {
		const enclave = await startEnclave({
			PP_TEE_MOCK_STUB_POLICY: "1",
			PP_TEE_MOCK_SIGNATURE_LIMIT: String(MAX_DIGESTS_PER_NULLIFIER + 1),
		})
		const closed = new Promise<number | null>((resolve) => enclave.child.once("close", resolve))
		const { callSealed } = await sealedClient(enclave.port)
		const canary = randomBytes(31).toString("hex")
		const answers: (string | undefined)[] = []
		const ask = async (shape: StubShape) => {
			const answer = await callSealed("signValidity", {
				...(await stubValidityRequest({ ...shape, salt: BigInt(`0x${canary}`) })),
				canary,
			})
			answers.push(answer)
			return answer === undefined ? "closed" : (JSON.parse(answer).error ?? "signed")
		}
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) expect(await ask({ nullifiers: [5n], outputs: [BigInt(i)] })).toBe("signed")
		expect(await ask({ nullifiers: [5n], outputs: [99n] })).toBe("CAP_REACHED")
		expect(await ask({ nullifiers: [6n] })).toBe("signed")
		expect(["UNAVAILABLE", "closed"]).toContain(await ask({ nullifiers: [7n] }))
		expect(await closed).toBe(1)
		for (const text of [...answers, enclave.output()]) expect(text ?? "").not.toContain(canary)
	}, 60_000)
})
