import { Buffer32 } from "@aztec-labs/foundation/buffer"
import { type ValidityBodyV1, validityDigestV1 } from "@pp/tee-policy/s1"
import type { SettleV2 } from "@pp/tee-policy/policy-signer"
import { type CosignExitV2, cosignExitDigestV2 } from "@pp/tee-policy/settle"

import { RpcError } from "./codec"
import type { SignerWithBudget } from "./signer-with-budget"

type Hex = `0x${string}`

/** What the enclave adds to a validity body it signs: its key's address and the 65-byte `r ‖ s ‖ v` signature. */
export type ValiditySignature = { signer: Hex; signature: Hex }

/** Signs what the policy passed: settles and validity bodies. */
export interface Cosigner {
	cosign(c: CosignExitV2, checkpointNumber: bigint): Promise<SettleV2>
	/** @throws RpcError `CAP_REACHED` when a required nullifier has its fill of signed bodies */
	signValidity(body: ValidityBodyV1): Promise<ValiditySignature>
}

/** Worker → main thread: sign `cosign`, first asked at `checkpointNumber`; or sign the validity `body`. */
export type CosignAsk =
	| { kind: "cosign"; id: number; cosign: CosignExitV2; checkpointNumber: bigint }
	| { kind: "validity"; id: number; body: ValidityBodyV1 }
/** Main thread → worker: the answer to ask `id`; no `result` means nothing was signed, for `error`'s reason if given. */
export type CosignAnswer = { kind: "cosigned"; id: number; result?: SettleV2 | ValiditySignature; error?: "CAP_REACHED" }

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

/**
 * How many distinct bodies the enclave signs that require one nullifier. A spend whose transaction failed can be asked
 * for again with new outputs, a few times; past that, a note's holder cannot drain the budget one body at a time.
 */
export const MAX_DIGESTS_PER_NULLIFIER = 4

/**
 * Nullifiers whose count is kept, least recently signed evicted first: about 220 bytes each, near 58 MB. An evicted
 * nullifier's count starts again from zero. Only a new signature adds counts (the memo answers a repeat), so evicting
 * one takes this many newer nullifiers in bodies the policy passed, at least 4,096 signatures of the budget.
 */
export const NULLIFIER_COUNTS_MAX = 262_144

/** Sets `key` as `map`'s newest entry, then drops the oldest entries past `max`. */
function setNewest<V>(map: Map<string, V>, key: string, value: V, max: number): void {
	map.delete(key)
	map.set(key, value)
	for (const oldest of map.keys()) {
		if (map.size <= max) break
		map.delete(oldest)
	}
}

/**
 * The enclave's only validity signer, on the main thread beside `SettleCosigner`, with which it shares one budget. A
 * repeat of a body gets the first answer and spends nothing, for as long as the key lives: the memo keeps one entry per
 * signature, about 230 bytes each, so the budget bounds it, near 230 MB at `MAX_SIGNATURES_PER_KEY`. A body is signed
 * only while each of its required nullifiers is under `MAX_DIGESTS_PER_NULLIFIER`; the check and the count happen in
 * the same synchronous step as the signature, and only for a body the policy passed, so a request it refuses never
 * takes a nullifier's slot.
 */
export class ValidityCosigner {
	/** Digest to signature; the signer is the one key's, so it is not stored. */
	readonly #memo = new Map<string, Hex>()
	readonly #counts = new Map<string, number>()

	constructor(
		private readonly signer: SignerWithBudget,
		private readonly countsMax = NULLIFIER_COUNTS_MAX,
	) {}

	/**
	 * @returns the signature, or `CAP_REACHED` with nothing signed or counted
	 * @throws Error once the budget is spent, with nothing remembered or counted
	 */
	sign(body: ValidityBodyV1): ValiditySignature | "CAP_REACHED" {
		// The digest refuses a list item that is not a 32-byte field, so the lower-cased nullifiers below are canonical, and
		// an empty nullifier list, so no body escapes the cap.
		const digest = validityDigestV1(body)
		const signer = this.signer.address.toString() as Hex
		const known = this.#memo.get(digest)
		if (known) return { signer, signature: known }
		const nullifiers = [...new Set(body.requiredNullifiers.map((n) => n.toLowerCase()))]
		if (nullifiers.some((n) => (this.#counts.get(n) ?? 0) >= MAX_DIGESTS_PER_NULLIFIER)) return "CAP_REACHED"
		const signature = this.signer.sign(Buffer32.fromString(digest)).toString() as Hex
		this.#memo.set(digest, signature)
		for (const n of nullifiers) setNewest(this.#counts, n, (this.#counts.get(n) ?? 0) + 1, this.countsMax)
		return { signer, signature }
	}

	/** How many bodies requiring `nullifier` were signed and are still counted. */
	countOf(nullifier: Hex): number {
		return this.#counts.get(nullifier.toLowerCase()) ?? 0
	}

	get size(): { memo: number; nullifiers: number } {
		return { memo: this.#memo.size, nullifiers: this.#counts.size }
	}
}

/** The main thread's signers, `SettleCosigner` and `ValidityCosigner`; each throws when it signs nothing for a fault. */
export type MainSigners = {
	cosign(c: CosignExitV2, checkpointNumber: bigint): SettleV2
	signValidity(body: ValidityBodyV1): ValiditySignature | "CAP_REACHED"
}

/**
 * The main thread's answer to `ask`: what `signers` signed, `CAP_REACHED`, or nothing when one throws, which `onFault`
 * hears. Runs synchronously, so two asks are never answered at once.
 */
export function answerAsk(signers: MainSigners | undefined, ask: CosignAsk, onFault: (stage: string, err: unknown) => void): CosignAnswer {
	const { id } = ask
	try {
		if (ask.kind === "cosign") return { kind: "cosigned", id, result: signers?.cosign(ask.cosign, ask.checkpointNumber) }
		const signed = signers?.signValidity(ask.body)
		return signed === "CAP_REACHED" ? { kind: "cosigned", id, error: signed } : { kind: "cosigned", id, result: signed }
	} catch (err) {
		onFault(ask.kind, err)
		return { kind: "cosigned", id }
	}
}

/** A worker's `Cosigner`: each ask goes to the main thread's signers and waits for its answer. */
export class PortCosigner implements Cosigner {
	#next = 0
	readonly #pending = new Map<number, { resolve: (r: SettleV2 | ValiditySignature) => void; reject: (e: Error) => void }>()

	constructor(private readonly post: (ask: CosignAsk) => void) {}

	cosign(cosign: CosignExitV2, checkpointNumber: bigint): Promise<SettleV2> {
		return this.#ask((id) => ({ kind: "cosign", id, cosign, checkpointNumber })) as Promise<SettleV2>
	}

	signValidity(body: ValidityBodyV1): Promise<ValiditySignature> {
		return this.#ask((id) => ({ kind: "validity", id, body })) as Promise<ValiditySignature>
	}

	answer({ id, result, error }: CosignAnswer): void {
		const waiting = this.#pending.get(id)
		if (!waiting) return
		this.#pending.delete(id)
		if (result) waiting.resolve(result)
		else waiting.reject(new RpcError(error ?? "UNAVAILABLE"))
	}

	#ask(make: (id: number) => CosignAsk): Promise<SettleV2 | ValiditySignature> {
		return new Promise((resolve, reject) => {
			const id = this.#next++
			this.#pending.set(id, { resolve, reject })
			try {
				this.post(make(id))
			} catch (err) {
				this.#pending.delete(id)
				reject(err)
			}
		})
	}
}
