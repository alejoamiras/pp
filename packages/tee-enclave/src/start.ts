// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/start.ts.
// Changed: file name, imports and formatting; the doc says when the returned promise settles.

// Enclave-runtime entry point. `main.ts` wires `NsmAttestationProvider` and calls `startEnclave(provider)`.
import type { AttestationProvider } from "./attestation-provider"

import { availableParallelism } from "node:os"

import { startRpcServer } from "./rpc"
import { SignatureBudget } from "./signature-budget"
import { createEnclaveKeyMaterial, toWorkerData } from "./worker-data"
import { WorkerPool } from "./worker-pool"

const LISTEN_PORT = parseInt(process.env.OXIDE_TEE_LISTEN_PORT ?? "5001", 10)

/**
 * Boot the enclave runtime: generate ephemeral keys, fetch the boot attestation, spawn the request worker pool, and
 * start the TCP RPC server on loopback. Resolves once the workers are ready and the server is told to listen, before
 * it is listening; a server error, a failed listen included, exits the process.
 */
export async function startEnclave(attestationProvider: AttestationProvider): Promise<void> {
	const material = await createEnclaveKeyMaterial(attestationProvider)
	const { userData } = material.attestation
	console.log(
		`[oxide-tee enclave] generated keys ` + `secp256k1Pub=(${userData.publicKeyX.toString()}, ${userData.publicKeyY.toString()})`,
	)

	const budget = SignatureBudget.create()
	console.log(`[oxide-tee enclave] signature budget: ${budget.effectiveLimit}`)

	const workerCount = availableParallelism()
	const pool = new WorkerPool(workerCount, toWorkerData(material, budget))
	await pool.start()
	console.log(`[oxide-tee enclave] ${workerCount} request workers ready`)

	const server = startRpcServer(
		(payload) => pool.dispatch(payload),
		{ host: "127.0.0.1", port: LISTEN_PORT },
		(err) => console.error("[oxide-tee enclave] socket error:", err),
	)
	server.on("listening", () => {
		console.log(`[oxide-tee enclave] listening on 127.0.0.1:${LISTEN_PORT}`)
	})
	server.on("error", (err) => {
		console.error("[oxide-tee enclave] server error:", err)
		process.exit(1)
	})
}
