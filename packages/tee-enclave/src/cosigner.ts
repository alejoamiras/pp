import { Buffer32 } from "@aztec-labs/foundation/buffer"
import type { SettleV2 } from "@pp/tee-policy/policy-signer"
import { type CosignExitV2, cosignExitDigestV2 } from "@pp/tee-policy/settle"

import { RpcError } from "./codec"
import type { SignerWithBudget } from "./signer-with-budget"

/** Signs a settle the policy passed. */
export interface Cosigner {
	cosign(c: CosignExitV2, checkpointNumber: bigint): Promise<SettleV2>
}

/** Worker → main thread: sign `cosign`, first asked at `checkpointNumber`. */
export type CosignAsk = { kind: "cosign"; id: number; cosign: CosignExitV2; checkpointNumber: bigint }
/** Main thread → worker: the answer to ask `id`; no `settle` means it was not signed. */
export type CosignAnswer = { kind: "cosigned"; id: number; settle?: SettleV2 }

/** The memo's key for `c`: the one place that says which co-signatures count as one. */
export const settleMemoKey = (c: CosignExitV2): string => `${c.teeRegistry}|${c.messageHash}|${c.exitId}`.toLowerCase()

/**
 * The enclave's only settle signer, on the main thread, so one memo sees every request whichever worker checked it. A
 * repeat gets the first answer and spends no budget. An entry is added only after its signature, so the budget bounds
 * the memo, which lives as long as the key.
 */
export class SettleCosigner {
	readonly #memo = new Map<string, SettleV2>()

	constructor(private readonly signer: SignerWithBudget) {}

	/** @throws Error once the budget is spent; nothing is remembered then */
	cosign(c: CosignExitV2, checkpointNumber: bigint): SettleV2 {
		const key = settleMemoKey(c)
		const known = this.#memo.get(key)
		if (known) return known
		const signature = this.signer.sign(Buffer32.fromString(cosignExitDigestV2(c))).toString() as SettleV2["signature"]
		const settle = { signature, exitId: c.exitId, checkpointNumber }
		this.#memo.set(key, settle)
		return settle
	}

	get size(): number {
		return this.#memo.size
	}
}

/** A worker's `Cosigner`: each ask goes to the main thread's `SettleCosigner` and waits for its answer. */
export class PortCosigner implements Cosigner {
	#next = 0
	readonly #pending = new Map<number, { resolve: (s: SettleV2) => void; reject: (e: Error) => void }>()

	constructor(private readonly post: (ask: CosignAsk) => void) {}

	cosign(cosign: CosignExitV2, checkpointNumber: bigint): Promise<SettleV2> {
		return new Promise((resolve, reject) => {
			const id = this.#next++
			this.#pending.set(id, { resolve, reject })
			this.post({ kind: "cosign", id, cosign, checkpointNumber })
		})
	}

	answer({ id, settle }: CosignAnswer): void {
		const waiting = this.#pending.get(id)
		if (!waiting) return
		this.#pending.delete(id)
		if (settle) waiting.resolve(settle)
		else waiting.reject(new RpcError("UNAVAILABLE"))
	}
}
