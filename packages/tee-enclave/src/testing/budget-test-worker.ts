// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/testing/budget_test_worker.ts.
// Changed: file name, imports and formatting; Bun runs it from source, so the import needs no `.ts` extension.

// SignatureBudget test stand-in: hammers `consume()` on the shared counter and reports how many
// succeeded. Spawned directly from source, which Bun runs as is.
import { parentPort, workerData } from "node:worker_threads"

import { SignatureBudget, type SignatureBudgetWorkerData } from "../signature-budget"

const { budget, attempts } = workerData as { budget: SignatureBudgetWorkerData; attempts: number }
const shared = SignatureBudget.fromWorkerData(budget)

let successes = 0
for (let i = 0; i < attempts; i++) {
	try {
		shared.consume()
		successes++
	} catch {
		// expected past the limit
	}
}
parentPort!.postMessage(successes)
