// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/testing/pool_test_worker.ts.
// Changed: file name, imports and formatting; the comments name Bun, not Node, as what runs it from source; 'cosign'
// and 'validity' ask the pool to sign and answer whether it did.

// WorkerPool test stand-in for worker-entry.ts: echoes requests uppercased; 'sleep:<ms>' awaits
// before responding; 'exit' kills the worker without responding; 'cosign' and 'validity' answer SIGNED, or UNSIGNED and
// the error code if one came. Spawned directly from source —
// Bun runs it as is, so no vitest transform or build step applies.
import { setTimeout as sleep } from "node:timers/promises"
import { parentPort } from "node:worker_threads"

import type { CosignAnswer } from "../cosigner"
import type { WorkerPoolMessage, WorkerRequest } from "../worker-pool"

const respond = (id: number, response: string) => parentPort!.postMessage({ kind: "response", id, response } satisfies WorkerPoolMessage)

parentPort!.on("message", (msg: WorkerRequest | CosignAnswer) => {
	if (msg.kind === "cosigned") {
		respond(msg.id, msg.result ? "SIGNED" : `UNSIGNED${msg.error ? ` ${msg.error}` : ""}`)
		return
	}
	void (async () => {
		const text = Buffer.from(msg.payload).toString("utf8")
		if (text === "exit") {
			process.exit(7)
		}
		if (text === "cosign") {
			const ask = { kind: "cosign", id: msg.id, cosign: {} as never, checkpointNumber: 1n } satisfies WorkerPoolMessage
			parentPort!.postMessage(ask)
			return
		}
		if (text === "validity") {
			parentPort!.postMessage({ kind: "validity", id: msg.id, body: {} as never } satisfies WorkerPoolMessage)
			return
		}
		if (text.startsWith("sleep:")) {
			await sleep(parseInt(text.slice("sleep:".length), 10))
		}
		parentPort!.postMessage({ kind: "response", id: msg.id, response: text.toUpperCase() } satisfies WorkerPoolMessage)
	})()
})
parentPort!.postMessage({ kind: "ready" } satisfies WorkerPoolMessage)
