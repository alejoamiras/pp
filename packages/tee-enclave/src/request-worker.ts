// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/worker_entry.ts.
// Changed: file name, imports and formatting; Barretenberg boots without a structured reference string; the session's
// signatures are asked of the main thread, and a worker signs nothing itself; the policy is a parameter, and
// worker-entry.ts runs the image's; a worker collects its heap after every so many bytes of requests and answers.

import { BackendType, Barretenberg, BarretenbergSync } from "@aztec-foundation/bb.js"

import { type MessagePort, parentPort, workerData } from "node:worker_threads"

import { type CosignAnswer, PortCosigner } from "./cosigner"
import { type EnclavePolicy, EnclavePolicySigner } from "./policy-signer"
import { collectionBudget, type EnclaveDispatcher, EnclaveSession, processFrame } from "./rpc"
import { type EnclaveWorkerData, fromWorkerData } from "./worker-data"
import type { WorkerPoolMessage, WorkerRequest } from "./worker-pool"

/** Serves the pool's requests on `port` under `policy` until the worker is terminated. */
export async function serveWorker(port: MessagePort, policy: EnclavePolicy): Promise<void> {
	// Nothing the enclave runs proves or commits, so it loads no SRS: no CRS file and no download. A one-point SRS is not
	// an option either: bb.js fetches one point compressed, and its WASM refuses a compressed buffer under 4 MiB.
	await Barretenberg.initSingleton({ backend: BackendType.Wasm, threads: 1, skipSrsInit: true })
	// bb.js keeps its first sync instance, and the policy's imports make one as the thread loads, on bb.js's default
	// backend: a native `bb` process wherever bb.js finds its binary, Wasm in the image, which deletes that binary. This
	// request picks the backend only if no import has made one.
	await BarretenbergSync.initSingleton({ backend: BackendType.Wasm })

	const { material } = fromWorkerData(workerData as EnclaveWorkerData)
	const cosigner = new PortCosigner((ask) => port.postMessage(ask satisfies WorkerPoolMessage))
	const session = new EnclaveSession(material, new EnclavePolicySigner(policy, cosigner))

	serveRequests(port, session, cosigner)
	port.postMessage({ kind: "ready" })
}

/**
 * Answers each request on `port` with `dispatcher`, and hands each cosign answer to `cosigner`. Every request gets
 * exactly one response; `collect` runs through one `collectionBudget` over the bytes of each request answered and of
 * its answer.
 */
export function serveRequests(
	port: MessagePort,
	dispatcher: EnclaveDispatcher,
	cosigner: Pick<PortCosigner, "answer">,
	collect?: () => void,
): void {
	const taken = collectionBudget(collect)
	port.on("message", (msg: WorkerRequest | CosignAnswer) => {
		if (msg.kind === "cosigned") {
			cosigner.answer(msg)
			return
		}
		// processFrame never throws. The answer keeps the id and a byte count, not the message, so the request's bytes
		// can go once they are read. The count is the buffer the request arrived in, which can be larger than its view.
		const { id, payload } = msg
		const held = payload.buffer.byteLength
		void processFrame(dispatcher, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)).then((response) => {
			port.postMessage({ kind: "response", id, response } satisfies WorkerPoolMessage)
			taken(held + response.length)
		})
	})
}

/** Runs `serveWorker` on this worker thread's port; a boot failure ends the process. */
export function runWorker(policy: EnclavePolicy): void {
	if (!parentPort) {
		throw new Error("worker_entry must run inside a worker thread")
	}
	serveWorker(parentPort, policy).catch((err) => {
		console.error("[oxide-tee enclave] worker boot failed:", err)
		process.exit(1)
	})
}
