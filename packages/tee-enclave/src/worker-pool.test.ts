// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/worker_pool.test.ts.
// Changed: Jest to Vitest; file name, imports and formatting; cases added: a request in flight at close, a co-signature
// ask the main thread signs or throws on, the bound on request bytes in flight, a request a worker cannot be sent, and
// one sealed request answered by two workers of the real entry, booted with an empty CRS directory.

import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Worker } from "node:worker_threads"

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"

import { ENCRYPTED_OUTER_METHOD, RpcError, encodeErrorResponse } from "./codec"
import { sealRequest } from "./encryption"
import { type EnclaveWorkerData, createEnclaveKeyMaterial, toWorkerData } from "./worker-data"
import { WorkerPool } from "./worker-pool"

const TEST_ENTRY = new URL("./testing/pool-test-worker.ts", import.meta.url)
// The fixture ignores workerData, so key material is not needed.
const NO_WORKER_DATA = {} as EnclaveWorkerData

describe("WorkerPool", () => {
	let pool: WorkerPool | undefined

	afterEach(async () => {
		await pool?.close()
		pool = undefined
		vi.unstubAllEnvs()
	})

	it("serves more concurrent requests than workers", async () => {
		pool = new WorkerPool(2, NO_WORKER_DATA, TEST_ENTRY)
		await pool.start()
		const requests = Array.from({ length: 8 }, (_, i) => `req-${i}`)
		const responses = await Promise.all(requests.map((text) => pool!.dispatch(Buffer.from(text))))
		expect(responses).toEqual(requests.map((text) => text.toUpperCase()))
	})

	it("interleaves requests on one worker when an earlier request awaits", async () => {
		pool = new WorkerPool(1, NO_WORKER_DATA, TEST_ENTRY)
		await pool.start()
		const settled: string[] = []
		const slow = pool.dispatch(Buffer.from("sleep:200")).then((r) => settled.push(r))
		const quick = pool.dispatch(Buffer.from("quick")).then((r) => settled.push(r))
		await Promise.all([slow, quick])
		expect(settled).toEqual(["QUICK", "SLEEP:200"])
	})

	it("rejects a request still in flight when it closes", async () => {
		pool = new WorkerPool(1, NO_WORKER_DATA, TEST_ENTRY)
		await pool.start()
		const inFlight = pool.dispatch(Buffer.from("sleep:2000"))
		// Handled from the start: it rejects at the close, before the assertion below awaits it.
		inFlight.catch(() => {})
		await pool.close()
		await expect(inFlight).rejects.toThrow("worker pool closed")
	})

	it("answers a worker's signature asks with the main thread's signature, a cap's code, or nothing when it throws", async () => {
		const settle = { signature: "0x01", exitId: "0x02", checkpointNumber: 1n } as never
		const validity = { signer: "0x03", signature: "0x04" } as const
		const exhausted = () => {
			throw new Error("signature budget exhausted")
		}
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			for (const [signers, expected] of [
				[{ cosign: () => settle, signValidity: () => validity }, ["SIGNED", "SIGNED"]],
				[{ cosign: () => settle, signValidity: () => "CAP_REACHED" as const }, ["SIGNED", "UNSIGNED CAP_REACHED"]],
				[{ cosign: exhausted, signValidity: exhausted }, ["UNSIGNED", "UNSIGNED"]],
			] as const) {
				pool = new WorkerPool(1, NO_WORKER_DATA, TEST_ENTRY, signers)
				await pool.start()
				expect([await pool.dispatch(Buffer.from("cosign")), await pool.dispatch(Buffer.from("validity"))]).toEqual(expected)
				await pool.close()
			}
			expect(error.mock.calls).toEqual([["[oxide-tee enclave] cosign error: Error"], ["[oxide-tee enclave] validity error: Error"]])
		} finally {
			error.mockRestore()
		}
	})

	it("answers BUSY, without a worker, a request whose bytes would pass the bound in flight, until an answer frees them", async () => {
		pool = new WorkerPool(1, NO_WORKER_DATA, TEST_ENTRY, undefined, 20)
		await pool.start()
		const slow = pool.dispatch(Buffer.from("sleep:200"))
		expect(await pool.dispatch(Buffer.from("twelve-bytes"))).toBe(encodeErrorResponse(new RpcError("BUSY")))
		expect(await pool.dispatch(Buffer.from("eleven-byte"))).toBe("ELEVEN-BYTE")
		expect(await slow).toBe("SLEEP:200")
		expect(await pool.dispatch(Buffer.from("twelve-bytes"))).toBe("TWELVE-BYTES")
	})

	it("rejects a request it cannot send to a worker, and holds none of its bytes", async () => {
		pool = new WorkerPool(1, NO_WORKER_DATA, TEST_ENTRY, undefined, 20)
		await pool.start()
		vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(() => {
			throw new Error("not cloneable")
		})
		await expect(pool.dispatch(Buffer.from("twelve-bytes"))).rejects.toThrow("not cloneable")
		expect(await pool.dispatch(Buffer.from("twelve-bytes"))).toBe("TWELVE-BYTES")
	})

	it("rejects new requests once closed", async () => {
		pool = new WorkerPool(1, NO_WORKER_DATA, TEST_ENTRY)
		await pool.start()
		await pool.close()
		await expect(pool.dispatch(Buffer.from("late"))).rejects.toThrow("worker pool is closed")
	})

	// Every worker is assumed to live as long as the process, so one that dies takes the enclave down.
	it("exits the process when a worker dies outside close()", async () => {
		pool = new WorkerPool(1, NO_WORKER_DATA, TEST_ENTRY)
		await pool.start()
		let resolveExit!: (code: unknown) => void
		const exited = new Promise((resolve) => (resolveExit = resolve))
		const exit = vi.spyOn(process, "exit").mockImplementation(((code: unknown) => resolveExit(code)) as never)
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			void pool.dispatch(Buffer.from("exit")).catch(() => {})
			expect(await exited).toBe(1)
		} finally {
			exit.mockRestore()
			error.mockRestore()
		}
	})

	// Each worker boots Barretenberg and holds the enclave keys. CRS_PATH names an empty directory, so a worker that loaded
	// or fetched a CRS would fail to boot or leave files there, whatever the host has cached in ~/.bb-crs.
	it("a repeated request answered by two workers gets two answers that both open, each with its own nonce", async () => {
		const crs = mkdtempSync(join(tmpdir(), "pp-crs-"))
		onTestFinished(() => rmSync(crs, { recursive: true, force: true }))
		vi.stubEnv("CRS_PATH", crs)
		const material = await createEnclaveKeyMaterial({ attest: (userData) => Promise.resolve(userData) })
		pool = new WorkerPool(2, toWorkerData(material))
		await pool.start()
		expect(readdirSync(crs)).toEqual([])
		const sealed = await sealRequest(material.encryptionKeypair.publicKey, Buffer.from('{"method":"getAttestation"}'))
		const body = Buffer.from(JSON.stringify({ method: ENCRYPTED_OUTER_METHOD, payload: sealed.wirePayload.toString("base64") }))
		// Least-loaded routing sends two requests in flight to two different idle workers.
		const answers = await Promise.all([pool.dispatch(body), pool.dispatch(body)])
		const responses = answers.map((a) => Buffer.from(JSON.parse(a).ciphertext, "base64"))
		const [first, second] = responses.map((r) => r.subarray(0, 12).toString("hex"))
		expect(first).not.toBe(second)
		for (const response of responses) {
			expect(JSON.parse((await sealed.openResponse(response)).toString("utf8"))).toMatchObject({ ok: true })
		}
	}, 60_000)
})
