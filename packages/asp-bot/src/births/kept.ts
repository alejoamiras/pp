import type { Inclusion, LabelledLog, PaymentVerdict, Verdict } from "./check"
import type { BirthPin, FoundBirth } from "./source"

/**
 * Verdicts are kept only when final: their receipt was anchored at or below the pin, agreed with itself and,
 * for an announcement, sat in the block the PXE found the event in. `at` is that block, and `txIndex` the
 * transaction's position in it.
 */
export type KeptShield = { verdict: Verdict; at: Required<Inclusion>; txHash: string; txIndex: number }
/** A payment's logs carry the label the intake derived, so a kept payment is never derived again. */
export type KeptPayment = { verdict: PaymentVerdict<LabelledLog>; block: number; txIndex: number }

/** A candidate payment as the node's log query placed it: its block, and the `E.x` its log names, unverified. */
export type Candidate = { block: number; ephX: bigint }

/**
 * One token's kept facts. `paidIn` maps a commitment to its candidate payments by tx hash; `paidThrough` is the last
 * block whose payments the scan has read whole, 0 before any.
 */
export type TokenFacts = {
	shields: Map<string, KeptShield>
	payments: Map<string, KeptPayment>
	paidIn: Map<bigint, Map<string, Candidate>>
	paidThrough: number
}

/**
 * A scan's facts, all proven on `frontier`'s chain. `proven`, when set, is a block of that chain that was
 * verified in it, so a reorg above it keeps the facts at or below it. A tick stages what it learns apart and
 * changes the generation only once its end check passes; a rollback copies the facts it keeps into new maps.
 */
export type Generation = { frontier: BirthPin; proven: BirthPin | null; tokens: Map<string, TokenFacts> }

export const emptyFacts = (): TokenFacts => ({ shields: new Map(), payments: new Map(), paidIn: new Map(), paidThrough: 0 })

/** The identity `distinct` gave an event: its transaction and every announced field, never its block. */
export const shieldKey = (f: FoundBirth): string =>
	`${f.txHash.toLowerCase()}:${f.event.label}:${f.event.secret}:${f.event.owner.toString()}:${f.event.amount}`

export const paymentKey = (commitment: bigint, txHash: string): string => `${commitment}:${txHash.toLowerCase()}`

function below<V>(m: Map<string, V>, height: number, block: (v: V) => number): Map<string, V> {
	return new Map([...m].filter(([, v]) => block(v) <= height))
}

/** New maps holding only the facts at or below `height`, the kept proven block a rollback returns to. */
export function factsThrough(f: TokenFacts, height: number): TokenFacts {
	const paidIn = new Map<bigint, Map<string, Candidate>>()
	for (const [commitment, txs] of f.paidIn) {
		const kept = new Map([...txs].filter(([, c]) => c.block <= height))
		if (kept.size > 0) paidIn.set(commitment, kept)
	}
	return {
		shields: below(f.shields, height, (v) => v.at.block),
		payments: below(f.payments, height, (v) => v.block),
		paidIn,
		paidThrough: Math.min(f.paidThrough, height),
	}
}

export const factCount = (f: TokenFacts): number => f.shields.size + f.payments.size

/** Adds `staged` to `base`, whose scan then reaches `staged`'s. Only a tick whose end check passed calls it. */
export function absorb(base: TokenFacts, staged: TokenFacts): void {
	base.paidThrough = staged.paidThrough
	for (const [k, v] of staged.shields) base.shields.set(k, v)
	for (const [k, v] of staged.payments) base.payments.set(k, v)
	for (const [commitment, txs] of staged.paidIn) {
		const into = base.paidIn.get(commitment) ?? new Map<string, Candidate>()
		for (const [txHash, c] of txs) into.set(txHash, c)
		base.paidIn.set(commitment, into)
	}
}
