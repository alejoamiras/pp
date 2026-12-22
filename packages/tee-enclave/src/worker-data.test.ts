// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/worker_data.test.ts.
// Changed: Jest to Vitest; file name, imports and formatting; openEncryptedPayload takes no domain; the session takes a
// cosigner, which opening and sealing never call; the worker data holds no signing key and no budget.

import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { sealRequest } from "./encryption"

import { describe, expect, it } from "vitest"

import { EnclaveSession } from "./rpc"
import { createEnclaveKeyMaterial, fromWorkerData, toWorkerData } from "./worker-data"

const STUB_ATTESTATION_PROVIDER = {
	attest: (userData: Buffer) => Promise.resolve(Buffer.concat([Buffer.from("stub-attestation:"), userData])),
}

/** Every value reachable from `root` through plain objects and arrays, with each typed array's buffer. */
function* reachable(root: unknown): Generator<unknown> {
	yield root
	if (ArrayBuffer.isView(root)) yield root.buffer
	else if (root !== null && typeof root === "object" && [Object.prototype, Array.prototype].includes(Object.getPrototypeOf(root)))
		for (const value of Object.values(root)) yield* reachable(value)
}

describe("enclave key material worker round trip", () => {
	// `workerData` crosses thread boundaries via the structured clone algorithm; `structuredClone`
	// applies the same one, so this covers what workers actually receive.
	it("survives the workerData structured clone", async () => {
		const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER)
		const { material: cloned } = fromWorkerData(structuredClone(toWorkerData(material)))

		// Workers sign nothing: neither the key's bytes nor the budget's shared counter reaches them. A view clones its whole
		// buffer, so the buffers are searched, not the views.
		const key = material.signingKey.toBuffer()
		for (const value of reachable(structuredClone(toWorkerData(material)))) {
			expect(value).not.toBeInstanceOf(SharedArrayBuffer)
			if (value instanceof ArrayBuffer) expect(Buffer.from(value).includes(key)).toBe(false)
		}
		expect("signingKey" in cloned).toBe(false)
		expect(cloned.attestation.attestation.equals(material.attestation.attestation)).toBe(true)
		expect(cloned.attestation.userData).toEqual(material.attestation.userData)
		expect(cloned.encryptionKeypair.publicKey).toEqual(material.encryptionKeypair.publicKey)
	})

	it("opens requests sealed to the original public key with the cloned CryptoKey, and seals readable responses", async () => {
		const material = await createEnclaveKeyMaterial(STUB_ATTESTATION_PROVIDER)
		const workerData = structuredClone(toWorkerData(material))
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

// Foundation reads SEED at a process's first draw and keeps the generator it picked for good, so each boot runs in a
// fresh process with the same seed: a key drawn from foundation would come out the same in both.
const SEEDED_BOOT = `
const { Buffer32 } = await import("@aztec-labs/foundation/buffer")
const { createEnclaveKeyMaterial } = await import(process.argv[1])
const m = await createEnclaveKeyMaterial({ attest: (u) => Promise.resolve(Buffer.from(u)) })
console.log(JSON.stringify({ key: m.signingKey.toString(), draw: Buffer32.random().toString() }))
`

async function seededBoot(): Promise<{ key: string; draw: string }> {
	const { stdout } = await promisify(execFile)(
		process.execPath,
		["-e", SEEDED_BOOT, fileURLToPath(new URL("./worker-data.ts", import.meta.url))],
		{
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			env: { ...process.env, SEED: "7" },
		},
	)
	return JSON.parse(stdout.trim().split("\n").at(-1) as string)
}

describe("the enclave's signing key", () => {
	it("does not follow SEED, which turns foundation's randomness into a counter", async () => {
		const [a, b] = await Promise.all([seededBoot(), seededBoot()])
		for (const boot of [a, b]) for (const word of [boot.key, boot.draw]) expect(word).toMatch(/^0x[0-9a-f]{64}$/)
		// The seed steers foundation in both boots: the draw after the key is the same.
		expect(a.draw).toBe(b.draw)
		expect(a.key).not.toBe(b.key)
	})
})
