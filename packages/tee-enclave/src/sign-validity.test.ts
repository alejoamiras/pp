import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { recoverAddress } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { validityDigestV1 } from "@pp/bridge-spec/aztec/validity"
import { VALIDITY_REFUSALS } from "@pp/tee-policy/refusals"
import { ValidityRequestV1Schema } from "@pp/tee-policy/requests"
import { openResponse, sealRequest } from "@pp/tee-seal"

import { randomBytes } from "node:crypto"

import { afterEach, describe, expect, it, vi } from "vitest"

import { ENCRYPTED_OUTER_METHOD, RESPONSE_FLOOR_BYTES, RPC_METHODS, SEALED_RESPONSE_FLOOR_BYTES } from "./codec"
import { MAX_DIGESTS_PER_NULLIFIER, PortCosigner, ValidityCosigner, answerAsk } from "./cosigner"
import { MAX_MESSAGE_SIZE, frame } from "./framing"
import { Secp256k1Signer } from "./libsecp256k1-signer"
import { EnclavePolicySigner, SignedValidityV1Schema } from "./policy-signer"
import { EnclaveSession, processFrame } from "./rpc"
import { SignatureBudget } from "./signature-budget"
import { SignerWithBudget } from "./signer-with-budget"
import {
	FAULT_AMOUNT,
	REFUSED_AMOUNT,
	STUB_POLICY,
	type StubShape,
	largestAnswerRequest,
	largestValidityRequest,
	stubValidityRequest,
} from "./testing/stub-validity"
import { createEnclaveKeyMaterial } from "./worker-data"

/** secp256k1's group order over two: a low-s signature's `s` is at most this. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

/**
 * A session under `STUB_POLICY` whose worker-side cosigner is answered by the main thread's `answerAsk`, as the pool
 * answers it; the attestation document is `documentBytes` long. Requests go in sealed by `@pp/tee-seal`, the wallet's
 * sealer.
 */
async function enclave({ limit = 10, documentBytes = 0 } = {}) {
	const material = await createEnclaveKeyMaterial({
		attest: (userData) => Promise.resolve(Buffer.concat([userData, Buffer.alloc(Math.max(0, documentBytes - userData.length))])),
	})
	const budget = new SignatureBudget(limit)
	const signer = new Secp256k1Signer(material.signingKey)
	const validity = new ValidityCosigner(new SignerWithBudget(signer, budget))
	const faults: string[] = []
	const main = {
		cosign: () => {
			throw new Error("unused")
		},
		signValidity: validity.sign.bind(validity),
	}
	const port: PortCosigner = new PortCosigner((ask) =>
		queueMicrotask(() => port.answer(answerAsk(main, ask, (stage) => faults.push(stage)))),
	)
	const session = new EnclaveSession(material, new EnclavePolicySigner(STUB_POLICY, port))
	const { publicKey } = material.encryptionKeypair
	const point = { x: new Uint8Array(publicKey.x.toBuffer()), y: new Uint8Array(publicKey.y.toBuffer()) }

	/** The outer frame for `inner` sealed to the enclave, and the key that opens its answer. */
	async function seal(inner: string) {
		const { payload, responseKey } = await sealRequest(point, new TextEncoder().encode(inner))
		const outer = jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: Buffer.from(payload).toString("base64") })
		return { outer: Buffer.from(outer), responseKey }
	}
	/** The enclave's answer to `sealed`: the outer response's text and the opened inner one's. */
	async function send({ outer, responseKey }: Awaited<ReturnType<typeof seal>>) {
		const response = await processFrame(session, outer)
		const ciphertext = Buffer.from(JSON.parse(response).ciphertext, "base64")
		return { response, inner: Buffer.from(await openResponse(responseKey, new Uint8Array(ciphertext))).toString() }
	}
	const ask = async (params: unknown, method = "signValidity", pad = "") => send(await seal(jsonStringify({ method, params }) + pad))

	return { material, budget, signer, validity, faults, session, seal, send, ask }
}

const sealedError = (code: string) => JSON.stringify({ ok: false, error: code }).padEnd(SEALED_RESPONSE_FLOOR_BYTES, " ")
const signed = (inner: string) => SignedValidityV1Schema.parse(JSON.parse(inner).result)
const request = (shape: StubShape) => stubValidityRequest(shape)
const hexOf = (n: bigint) => new Fr(n).toString()

afterEach(() => vi.restoreAllMocks())

describe("signValidity", () => {
	it("signs the body the policy returns, with the enclave's key over its digest, low s, for one unit", async () => {
		const { ask, budget, signer } = await enclave()
		const { inner } = await ask(await request({ nullifiers: [5n], outputs: [6n], exits: 1 }))
		expect(inner).toHaveLength(SEALED_RESPONSE_FLOOR_BYTES)
		const s1 = signed(inner)
		const { signer: address, signature, ...body } = s1
		expect(body.requiredNullifiers).toEqual([hexOf(5n)])
		expect(address).toBe(signer.address.toString())
		const sig = Signature.fromString(signature)
		expect([27, 28]).toContain(sig.v)
		expect(sig.s.toBigInt()).toBeLessThanOrEqual(HALF_N)
		expect(recoverAddress(Buffer32.fromString(validityDigestV1(body)), sig).equals(signer.address)).toBe(true)
		expect(budget.remaining()).toBe(9)
	})

	it("refuses an unsealed request before reading it, and spends nothing", async () => {
		const { session, budget, validity } = await enclave()
		const params = await request({ nullifiers: [5n] })
		const text = await processFrame(session, Buffer.from(jsonStringify({ method: "signValidity", params })))
		expect(text).toBe(JSON.stringify({ ok: false, error: "METHOD_REFUSED" }).padEnd(RESPONSE_FLOOR_BYTES, " "))
		expect([budget.remaining(), validity.size.memo]).toEqual([10, 0])
	})

	it("answers a replayed ciphertext and a fresh repeat with the first signature, for one unit", async () => {
		const { seal, send, ask, budget, validity } = await enclave()
		const req = await request({ nullifiers: [5n] })
		const sealed = await seal(jsonStringify({ method: "signValidity", params: req }))
		const first = await send(sealed)
		expect((await send(sealed)).inner).toBe(first.inner)
		expect((await ask(req)).inner).toBe(first.inner)
		expect([budget.remaining(), validity.countOf(hexOf(5n))]).toEqual([9, 1])
	})

	it("signs at most its cap of bodies requiring one nullifier, then answers CAP_REACHED and spends nothing", async () => {
		const { ask, budget, validity } = await enclave()
		const x = 5n
		const answers = []
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++)
			answers.push((await ask(await request({ nullifiers: [x], outputs: [BigInt(100 + i)] }))).inner)
		expect(new Set(answers.map((a) => signed(a).signature)).size).toBe(MAX_DIGESTS_PER_NULLIFIER)
		const past = await request({ nullifiers: [9n, x], outputs: [99n] })
		expect((await ask(past)).inner).toBe(sealedError("CAP_REACHED"))
		expect(budget.remaining()).toBe(10 - MAX_DIGESTS_PER_NULLIFIER)
		// Nothing about the refused body is counted, and a repeat of a signed one is still answered.
		expect(validity.countOf(hexOf(9n))).toBe(0)
		expect((await ask(await request({ nullifiers: [x], outputs: [100n] }))).inner).toBe(answers[0])
		expect((await ask(await request({ nullifiers: [9n] }))).inner).toMatch(/"ok":true/)
	})

	it("counts only bodies the policy passed: refused and faulted requests naming a nullifier leave its cap whole", async () => {
		const { ask, budget, validity, faults } = await enclave()
		const x = 5n
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER + 2; i++) {
			const refused = await request({ nullifiers: [x], amount: REFUSED_AMOUNT, outputs: [BigInt(i)] })
			expect((await ask(refused)).inner).toBe(sealedError(VALIDITY_REFUSALS[0]))
			expect((await ask(await request({ nullifiers: [x], amount: FAULT_AMOUNT, outputs: [BigInt(i)] }))).inner).toBe(
				sealedError("UNAVAILABLE"),
			)
		}
		expect([validity.countOf(hexOf(x)), budget.remaining(), faults]).toEqual([0, 10, []])
		expect(signed((await ask(await request({ nullifiers: [x] }))).inner).requiredNullifiers).toEqual([hexOf(x)])
		expect(validity.countOf(hexOf(x))).toBe(1)
	})

	it("answers every outcome, and an attestation of a 16 KiB document, in one size", async () => {
		const { ask, budget } = await enclave({ limit: MAX_DIGESTS_PER_NULLIFIER + 2, documentBytes: 16 * 1024 })
		const outcomes = [
			await ask(await request({ nullifiers: [1n << 200n] })),
			await ask(await largestAnswerRequest()),
			await ask(await request({ nullifiers: [5n], amount: REFUSED_AMOUNT })),
			await ask(await request({ nullifiers: [5n], amount: FAULT_AMOUNT })),
			await ask({ not: "a request" }),
			await ask(await request({ nullifiers: [5n] }), "cosignSettle"),
			await ask(undefined, "getAttestation"),
		]
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) await ask(await request({ nullifiers: [7n], outputs: [BigInt(i)] }))
		outcomes.push(await ask(await request({ nullifiers: [7n], outputs: [99n] })))
		expect(budget.remaining()).toBe(0)
		outcomes.push(await ask(await request({ nullifiers: [8n] })))
		const codes = outcomes.map(({ inner }) => JSON.parse(inner).error ?? "ok")
		expect(codes).toEqual([
			"ok",
			"ok",
			VALIDITY_REFUSALS[0],
			"UNAVAILABLE",
			"REQUEST_MALFORMED",
			"METHOD_REFUSED",
			"ok",
			"CAP_REACHED",
			"UNAVAILABLE",
		])
		for (const { inner } of outcomes) expect(inner).toHaveLength(SEALED_RESPONSE_FLOOR_BYTES)
		expect(new Set(outcomes.map(({ response }) => response.length)).size).toBe(1)
	})

	it("takes the largest request the schema takes, sealed in one frame, and refuses one past the cap unread", async () => {
		const { ask, seal, send, budget } = await enclave()
		const largest = await largestValidityRequest()
		const inner = jsonStringify({ method: "signValidity", params: largest })
		await expect(ValidityRequestV1Schema.parseAsync(JSON.parse(inner).params)).resolves.toBeDefined()
		const cap = RPC_METHODS.signValidity.maxBytes
		expect(inner.length).toBeLessThanOrEqual(cap)
		const sealed = await seal(inner + " ".repeat(cap - inner.length))
		expect(frame(sealed.outer).length).toBeLessThanOrEqual(MAX_MESSAGE_SIZE)
		expect(signed((await send(sealed)).inner).requiredNullifiers).toHaveLength(largest.claims.length)
		expect((await ask(largest, "signValidity", " ".repeat(cap - inner.length + 1))).inner).toBe(sealedError("REQUEST_MALFORMED"))
		expect(budget.remaining()).toBe(9)
	}, 60_000)

	it("answers a cap hit and an exhausted budget with different codes, and never a byte of the request", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})
		const canary = randomBytes(31).toString("hex")
		const salt = BigInt(`0x${canary}`)
		const { ask } = await enclave({ limit: MAX_DIGESTS_PER_NULLIFIER + 1 })
		const answers: string[] = []
		const askWith = async (shape: StubShape) => {
			const { inner, response } = await ask({ ...(await request({ ...shape, salt })), canary })
			answers.push(inner, response)
			return JSON.parse(inner).error
		}
		for (let i = 0; i < MAX_DIGESTS_PER_NULLIFIER; i++) await askWith({ nullifiers: [5n], outputs: [BigInt(i)] })
		expect(await askWith({ nullifiers: [5n], outputs: [99n] })).toBe("CAP_REACHED")
		expect(await askWith({ nullifiers: [6n] })).toBeUndefined()
		expect(await askWith({ nullifiers: [7n] })).toBe("UNAVAILABLE")
		for (const text of [...answers, ...errors.mock.calls.flat().map(String)]) expect(text).not.toContain(canary)
	})
})
