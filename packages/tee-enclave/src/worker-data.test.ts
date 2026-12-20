// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/worker_data.test.ts.
// Changed: Jest to Vitest; file name, imports and formatting; openEncryptedPayload takes no domain; the session takes a
// cosigner, which opening and sealing never call; the worker data holds no signing key.

import { sealRequest } from "./encryption"

import { describe, expect, it } from "vitest"

import { EnclaveSession } from "./rpc"
import { SignatureBudget } from "./signature-budget"
import { createEnclaveKeyMaterial, fromWorkerData, toWorkerData } from "./worker-data"

const STUB_ATTESTATION_PROVIDER = {
	attest: (userData: Buffer) => Promise.resolve(Buffer.concat([Buffer.from("stub-attestation:"), userData])),
}

describe("enclave key material worker round trip", () => {
	// `workerData` crosses thread boundaries via the structured clone algorithm; `structuredClone`
	// applies the same one, so this covers what workers actually receive.
	it("survives the workerData structured clone", async () => {
		const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER)
		const { material: cloned } = fromWorkerData(structuredClone(toWorkerData(material, new SignatureBudget(10))))

		expect(Object.keys(structuredClone(toWorkerData(material, new SignatureBudget(10))))).not.toContain("signingKey")
		expect("signingKey" in cloned).toBe(false)
		expect(cloned.attestation.attestation.equals(material.attestation.attestation)).toBe(true)
		expect(cloned.attestation.userData).toEqual(material.attestation.userData)
		expect(cloned.encryptionKeypair.publicKey).toEqual(material.encryptionKeypair.publicKey)
	})

	it("opens requests sealed to the original public key with the cloned CryptoKey, and seals readable responses", async () => {
		const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER)
		const workerData = structuredClone(toWorkerData(material, new SignatureBudget(10)))
		const { material: cloned } = fromWorkerData(workerData)
		const unused = () => Promise.reject(new Error("unused"))
		const session = new EnclaveSession(cloned, { cosignSettle: unused, signValidity: unused })

		const sealed = await sealRequest(material.encryptionKeypair.publicKey, Buffer.from("ping"))
		const opened = await session.openEncryptedPayload(sealed.wirePayload)
		expect(opened.innerPlaintext.toString("utf8")).toBe("ping")

		const response = await opened.sealResponse(Buffer.from("pong"))
		expect((await sealed.openResponse(response)).toString("utf8")).toBe("pong")
	})
})
