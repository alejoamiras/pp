// SPDX-License-Identifier: Apache-2.0
// Copied from Oxide (github.com/aztec-labs-eng/oxide) commit 65a5c813, Apache-2.0, yarn-project/tee-enclave/src/worker_pool.ts.
// Changed: file name, imports and formatting; the default entry is worker-entry.ts, which Bun runs from source; a
// worker's settle and validity signature asks are answered by the pool's `signers`, on the main thread; no worker signs;
// the request bytes in flight are bounded, a request past the bound answered BUSY.

import { Worker } from "node:worker_threads"

import { RpcError, encodeErrorResponse } from "./codec"
import { answerAsk, type CosignAsk, type MainSigners } from "./cosigner"
import { logEnclaveError } from "./rpc"
import type { EnclaveWorkerData } from "./worker-data"

/**
 * The most request bytes the workers hold at once; a request past it is answered `BUSY` before a worker sees it. A
 * request the structural caps in rpc.ts admit parses to at most about 7 times its size (measured on Bun 1.4.2), so the
 * requests in flight hold under 250 MB parsed. It admits three sealed requests at the validity cap, so three of the
 * largest request a wallet writes.
 */
export const IN_FLIGHT_BYTES_MAX = 32 * 1024 * 1024

interface PendingRequest {
	resolve: (response: string) => void
	reject: (err: Error) => void
	bytes: number
}

/** Pool → worker: one request frame. */
export interface WorkerRequest {
	kind: "request"
	id: number
	payload: Uint8Array
}

/** Worker → pool: `ready` once after boot, then one `response` per request id, and any co-signature asks. */
export type WorkerPoolMessage = { kind: "ready" } | { kind: "response"; id: number; response: string } | CosignAsk

/**
 * Pool of request workers over the shared enclave key material; the signatures they ask for are made by the pool's
 * `signers`, on the main thread, one ask at a time.
 *
 * Every request goes straight to the worker with the fewest outstanding requests, tagged with an
 * id the worker echoes back in its response. Workers are assumed alive for the process lifetime:
 * a worker exiting outside `close()` brings the whole enclave down.
 */
export class WorkerPool {
	private readonly workers: Worker[] = []
	private readonly pending = new Map<number, PendingRequest>()
	private readonly load = new Map<Worker, number>()
	private nextId = 0
	private closed = false
	private inFlightBytes = 0

	constructor(
		private readonly size: number,
		private readonly workerData: EnclaveWorkerData,
		private readonly entry: URL = new URL("./worker-entry.ts", import.meta.url),
		private readonly signers?: MainSigners,
		private readonly maxInFlightBytes = IN_FLIGHT_BYTES_MAX,
	) {
		if (size < 1) {
			throw new Error(`worker pool size must be >= 1, got ${size}`)
		}
	}

	/** Spawns all workers; resolves once every one is ready to take requests. */
	async start(): Promise<void> {
		await Promise.all(Array.from({ length: this.size }, () => this.spawn()))
	}

	dispatch(payload: Buffer): Promise<string> {
		if (this.closed) {
			return Promise.reject(new Error("worker pool is closed"))
		}
		const worker = this.leastLoaded()
		if (!worker) {
			return Promise.reject(new Error("worker pool is not started"))
		}
		if (this.inFlightBytes + payload.length > this.maxInFlightBytes) {
			return Promise.resolve(encodeErrorResponse(new RpcError("BUSY")))
		}
		this.inFlightBytes += payload.length
		this.load.set(worker, this.load.get(worker)! + 1)
		return new Promise((resolve, reject) => {
			const id = this.nextId++
			this.pending.set(id, { resolve, reject, bytes: payload.length })
			try {
				worker.postMessage({ kind: "request", id, payload } satisfies WorkerRequest)
			} catch (err) {
				this.pending.delete(id)
				this.inFlightBytes -= payload.length
				this.load.set(worker, this.load.get(worker)! - 1)
				reject(err)
			}
		})
	}

	async close(): Promise<void> {
		this.closed = true
		for (const req of this.pending.values()) {
			req.reject(new Error("worker pool closed"))
		}
		this.pending.clear()
		await Promise.all(this.workers.map((worker) => worker.terminate()))
	}

	private leastLoaded(): Worker | undefined {
		let best: Worker | undefined
		let bestLoad = Infinity
		for (const worker of this.workers) {
			const load = this.load.get(worker)!
			if (load < bestLoad) {
				best = worker
				bestLoad = load
			}
		}
		return best
	}

	/** Resolves once the worker signals ready; rejects if it exits first. */
	private spawn(): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const worker = new Worker(this.entry, { workerData: this.workerData })

			worker.on("message", (msg: WorkerPoolMessage) => {
				if (msg.kind === "ready") {
					this.workers.push(worker)
					this.load.set(worker, 0)
					resolve()
					return
				}
				if (msg.kind === "cosign" || msg.kind === "validity") {
					worker.postMessage(answerAsk(this.signers, msg, logEnclaveError))
					return
				}
				const req = this.pending.get(msg.id)
				if (!req) {
					return
				}
				this.pending.delete(msg.id)
				this.inFlightBytes -= req.bytes
				this.load.set(worker, this.load.get(worker)! - 1)
				req.resolve(msg.response)
			})

			const die = (cause: unknown) => {
				if (this.closed) {
					return
				}
				logEnclaveError("worker", cause)
				if (!this.workers.includes(worker)) {
					reject(cause instanceof Error ? cause : new Error(String(cause)))
					return
				}
				console.error("[oxide-tee enclave] worker exited; shutting down")
				process.exit(1)
			}

			worker.on("error", die)
			worker.on("exit", (code) => die(new Error(`worker exited with code ${code}`)))
		})
	}
}
