// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/start.ts.
// Changed: file name, imports and formatting; the doc says when the returned promise settles; the main thread holds the
// settle and validity signers and their memos over one budget, and exits once the budget is spent; the worker count,
// the signature limit and the worker entry are parameters; the listening log names the bound port; a socket error is
// logged as its code; the enclave does not start when a sealed attestation answer would outgrow the sealed floor; the
// worker count is capped; the main thread collects its heap once a turn after requests settle.

// Enclave-runtime entry point. `main.ts` wires `NsmAttestationProvider` and calls `startEnclave(provider)`.
import type { AttestationProvider } from "./attestation-provider"

import type { AddressInfo } from "node:net"
import { availableParallelism } from "node:os"

import { SEALED_RESPONSE_FLOOR_BYTES, encodeOkResponse } from "./codec"
import { SettleCosigner, ValidityCosigner } from "./cosigner"
import { Secp256k1Signer } from "./libsecp256k1-signer"
import { collectGarbage, startRpcServer } from "./rpc"
import { MAX_SIGNATURES_PER_KEY, SignatureBudget } from "./signature-budget"
import { SignerWithBudget } from "./signer-with-budget"
import { createEnclaveKeyMaterial, toWorkerData } from "./worker-data"
import { WorkerPool } from "./worker-pool"

const LISTEN_PORT = parseInt(process.env.OXIDE_TEE_LISTEN_PORT ?? "5001", 10)

/**
 * The most request workers the enclave runs, whatever its vCPU count. A worker holds the requests it serves and
 * collects its heap between them, so the memory the enclave needs grows with this: at 4 workers, bursts of 64
 * connections sending the largest requests the caps admit grew it by at most 1.15 GB (measured, under CPU contention
 * too), the frames the connections buffer most of that.
 */
export const MAX_REQUEST_WORKERS = 4

let collectionQueued = false

/** Queues one collection of the main thread's heap for the next turn, however many requests settle in this one. */
function queueCollection(): void {
	if (collectionQueued) return
	collectionQueued = true
	setImmediate(() => {
		collectionQueued = false
		collectGarbage()
	})
}

/**
 * Boot the enclave runtime: generate ephemeral keys, fetch the boot attestation, spawn the request worker pool, and
 * start the TCP RPC server on loopback. Resolves once the workers are ready and the server is told to listen, before
 * it is listening; a server error, a failed listen included, exits the process.
 */
export async function startEnclave(
	attestationProvider: AttestationProvider,
	workerCount = Math.min(availableParallelism(), MAX_REQUEST_WORKERS),
	signatureLimit = MAX_SIGNATURES_PER_KEY,
	workerEntry?: URL,
): Promise<void> {
	const material = await createEnclaveKeyMaterial(attestationProvider)
	// Past the floor, a sealed attestation answer would be told apart from every other sealed answer by its size.
	if (encodeOkResponse(material.attestation, SEALED_RESPONSE_FLOOR_BYTES).length > SEALED_RESPONSE_FLOOR_BYTES) {
		throw new Error("the attestation outgrows the sealed response floor")
	}
	const { userData } = material.attestation
	console.log(
		`[oxide-tee enclave] generated keys ` + `secp256k1Pub=(${userData.publicKeyX.toString()}, ${userData.publicKeyY.toString()})`,
	)

	const budget = SignatureBudget.create(signatureLimit)
	console.log(`[oxide-tee enclave] signature budget: ${budget.effectiveLimit}`)
	// The first signature past the budget is refused, and it ends the process, the key with it.
	const spent = SignatureBudget.fromWorkerData(budget.toWorkerData(), () => {
		console.error("[oxide-tee enclave] signature budget exhausted; shutting down")
		setImmediate(() => process.exit(1))
	})
	const signer = new SignerWithBudget(new Secp256k1Signer(material.signingKey), spent)
	const [settles, validity] = [new SettleCosigner(signer), new ValidityCosigner(signer)]

	const pool = new WorkerPool(workerCount, toWorkerData(material), workerEntry, {
		cosign: (c, n) => settles.cosign(c, n),
		signValidity: (body) => validity.sign(body),
	})
	await pool.start()
	console.log(`[oxide-tee enclave] ${workerCount} request workers ready`)

	const server = startRpcServer(
		(payload) => pool.dispatch(payload).finally(queueCollection),
		{ host: "127.0.0.1", port: LISTEN_PORT },
		(err) => console.error("[oxide-tee enclave] socket error:", (err as NodeJS.ErrnoException).code ?? "unknown"),
	)
	server.on("listening", () => {
		console.log(`[oxide-tee enclave] listening on 127.0.0.1:${(server.address() as AddressInfo).port}`)
	})
	server.on("error", (err) => {
		console.error("[oxide-tee enclave] server error:", err)
		process.exit(1)
	})
}
