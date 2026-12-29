import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { recoverAddress } from "@aztec-labs/foundation/crypto/secp256k1-signer"
import { Signature } from "@aztec-labs/foundation/eth-signature"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { SYNTHETIC_CORE as CORE, largestSettleRequest, nextCheckpoint, settleWorld } from "@pp/tee-policy/fixtures/synthetic"
import { SettleRequestV2Schema, SettleV2Schema } from "@pp/tee-policy/requests"
import { checkSettle, cosignExitDigestV2 } from "@pp/tee-policy/settle"

import { describe, expect, it } from "vitest"

import { ENCRYPTED_OUTER_METHOD, RESPONSE_FLOOR_BYTES, RPC_METHODS, SEALED_RESPONSE_FLOOR_BYTES } from "./codec"
import { PortCosigner, SettleCosigner } from "./cosigner"
import { sealRequest } from "./encryption"
import { Secp256k1Signer } from "./libsecp256k1-signer"
import { ENCLAVE_POLICY, EnclavePolicySigner } from "./policy-signer"
import { EnclaveSession, PLAINTEXT_STRUCTURE_MAX, processFrame } from "./rpc"
import { SignatureBudget } from "./signature-budget"
import { SignerWithBudget } from "./signer-with-budget"
import { createEnclaveKeyMaterial } from "./worker-data"

const STUB_ATTESTATION_PROVIDER = { attest: (userData: Buffer) => Promise.resolve(userData) }

/** A session whose settle signer and budget are in reach of the test. */
async function enclave(limit = 10) {
	const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER)
	const budget = new SignatureBudget(limit)
	const signer = new Secp256k1Signer(material.signingKey)
	const cosigner = new SettleCosigner(new SignerWithBudget(signer, budget))
	const unused = () => Promise.reject(new Error("unused"))
	const session = new EnclaveSession(
		material,
		new EnclavePolicySigner(ENCLAVE_POLICY, { cosign: async (c, n) => cosigner.cosign(c, n), signValidity: unused }),
	)
	const frameOf = (request: unknown, pad = "") => Buffer.from(jsonStringify({ method: "cosignSettle", params: request }) + pad)
	const ask = (request: unknown, pad?: string) => processFrame(session, frameOf(request, pad))
	return { material, budget, signer, cosigner, session, frameOf, ask }
}

const refusal = (code: string, floor = RESPONSE_FLOOR_BYTES) => JSON.stringify({ ok: false, error: code }).padEnd(floor, " ")

describe("cosignSettle", () => {
	it("co-signs a settle the policy passes, the signature recovering to the enclave's key, for one unit", async () => {
		const w = await settleWorld(CORE)
		const { ask, budget, signer } = await enclave()
		const text = await ask(w.request)
		expect(text).toHaveLength(RESPONSE_FLOOR_BYTES)
		const settle = SettleV2Schema.parse(JSON.parse(text).result)
		const c = await checkSettle(w.request)
		expect(settle).toEqual({ signature: expect.any(String), exitId: c.exitId, checkpointNumber: 7n })
		const digest = Buffer32.fromString(cosignExitDigestV2(c))
		expect(recoverAddress(digest, Signature.fromString(settle.signature)).equals(signer.address)).toBe(true)
		expect(budget.remaining()).toBe(9)
	})

	it("answers a refusal with its code alone, as long as a co-signature, and spends nothing", async () => {
		const { ask, budget } = await enclave()
		const text = await ask((await settleWorld(CORE, { regAt: 6n })).request)
		expect(text).toBe(refusal("S2_SIGNER_UNREGISTERED"))
		expect(budget.remaining()).toBe(10)
	})

	it("signs one exit under two archives once each, each over its own digest, and answers repeats for nothing", async () => {
		const w = await settleWorld(CORE)
		const requests = [w.request, await nextCheckpoint(w)]
		const { ask, budget, signer } = await enclave()
		const answers = requests.map(() => new Set<string>())
		for (let i = 0; i < 10; i++) answers[i % 2]!.add(await ask(requests[i % 2]))
		expect(answers.map((a) => a.size)).toEqual([1, 1])
		const settles = answers.map((a) => SettleV2Schema.parse(JSON.parse([...a][0]!).result))
		for (const [i, settle] of settles.entries()) {
			const digest = Buffer32.fromString(cosignExitDigestV2(await checkSettle(requests[i]!)))
			expect(recoverAddress(digest, Signature.fromString(settle.signature)).equals(signer.address)).toBe(true)
			expect(settle.checkpointNumber).toBe(requests[i]!.checkpointNumber)
		}
		expect(settles[1]!.exitId).toBe(settles[0]!.exitId)
		expect(budget.remaining()).toBe(8)
	})

	it("answers one digest asked under two checkpoint numbers with one signature and each its own number, for one unit", async () => {
		const w = await settleWorld(CORE)
		const { ask, budget } = await enclave()
		const texts = [await ask(w.request), await ask({ ...w.request, checkpointNumber: 9n })]
		const [first, second] = texts.map((t) => SettleV2Schema.parse(JSON.parse(t).result))
		expect(second!.signature).toBe(first!.signature)
		expect([first!.checkpointNumber, second!.checkpointNumber]).toEqual([7n, 9n])
		expect(budget.remaining()).toBe(9)
	})

	it("signs each digest once, remembers only what it signed, and refuses once the budget is spent", async () => {
		const worlds = await Promise.all([0, 1, 2].map(() => settleWorld(CORE)))
		const { ask, budget, cosigner } = await enclave(2)
		const [a, b] = [await ask(worlds[0]!.request), await ask(worlds[1]!.request)]
		expect(a).not.toBe(b)
		expect(await ask(worlds[2]!.request)).toBe(refusal("UNAVAILABLE"))
		expect(cosigner.size).toBe(2)
		expect(await ask(worlds[0]!.request)).toBe(a)
		expect(budget.remaining()).toBe(0)
	})

	it("takes the largest request the schema takes, and refuses one past the cap before parsing it", async () => {
		const w = await settleWorld(CORE)
		const { ask, budget, frameOf } = await enclave()
		const largest = frameOf(largestSettleRequest(w.request))
		expect(largest.length).toBeLessThanOrEqual(RPC_METHODS.cosignSettle.maxBytes)
		expect([...largest.toString()].filter((c) => "{[,:".includes(c)).length).toBeLessThanOrEqual(PLAINTEXT_STRUCTURE_MAX)
		await expect(SettleRequestV2Schema.parseAsync(JSON.parse(largest.toString()).params)).resolves.toBeDefined()
		const pad = " ".repeat(RPC_METHODS.cosignSettle.maxBytes)
		expect(await ask(w.request, pad)).toBe(refusal("REQUEST_MALFORMED"))
		expect(budget.remaining()).toBe(10)
	})

	it("refuses a settle request inside a sealed one", async () => {
		const w = await settleWorld(CORE)
		const { material, session, frameOf, budget } = await enclave()
		const seal = await sealRequest(material.encryptionKeypair.publicKey, frameOf(w.request))
		const body = jsonStringify({ method: ENCRYPTED_OUTER_METHOD, payload: seal.wirePayload.toString("base64") })
		const outer = JSON.parse(await processFrame(session, Buffer.from(body)))
		const inner = (await seal.openResponse(Buffer.from(outer.ciphertext, "base64"))).toString()
		expect(inner).toBe(refusal("METHOD_REFUSED", SEALED_RESPONSE_FLOOR_BYTES))
		expect(budget.remaining()).toBe(10)
	})

	it("a worker's ask the main thread does not sign fails as the enclave's own fault", async () => {
		const asks: number[] = []
		const port = new PortCosigner((ask) => asks.push(ask.id))
		const pending = port.cosign((await checkSettle((await settleWorld(CORE)).request)) as never, 7n)
		port.answer({ kind: "cosigned", id: asks[0]! })
		await expect(pending).rejects.toMatchObject({ code: "UNAVAILABLE" })
	})
})
