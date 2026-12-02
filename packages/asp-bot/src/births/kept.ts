import type { Inclusion, PaymentVerdict, RequestRefusal, Verdict } from "./check"
import type { BirthPin, FoundBirth, FoundRequest } from "./source"

/**
 * Verdicts are kept only when final: their receipt was anchored at or below the pin, agreed with itself and,
 * for an announcement, sat in the block the PXE found the event in. `at` is that block.
 */
export type KeptShield = { verdict: Verdict; at: Required<Inclusion>; txHash: string }
export type KeptOpening = { verdict: RequestRefusal | null; at: Required<Inclusion>; found: FoundRequest }
export type KeptPayment = { verdict: PaymentVerdict; block: number }

/** One token's kept facts. `paidIn` maps a commitment to its candidate payments' tx hashes and blocks. */
export type TokenFacts = {
	shields: Map<string, KeptShield>
	openings: Map<string, KeptOpening>
	payments: Map<string, KeptPayment>
	paidIn: Map<bigint, Map<string, number>>
}

/**
 * A scan's facts, all proven on `frontier`'s chain. `proven`, when set, is a block of that chain that was
 * verified in it, so a reorg above it keeps the facts at or below it. A tick stages what it learns apart and
 * changes the generation only once its end check passes; a rollback copies the facts it keeps into new maps.
 */
export type Generation = { frontier: BirthPin; proven: BirthPin | null; tokens: Map<string, TokenFacts> }

export const emptyFacts = (): TokenFacts => ({ shields: new Map(), openings: new Map(), payments: new Map(), paidIn: new Map() })

/** The identity `distinct` gave an event: its transaction and every announced field, never its block. */
export const shieldKey = (f: FoundBirth): string =>
	`${f.txHash.toLowerCase()}:${f.event.label}:${f.event.secret}:${f.event.owner.toString()}:${f.event.amount}`

export const requestKey = (f: FoundRequest): string => {
	const { label, secret, keyHash, commitment } = f.event
	return `${f.txHash.toLowerCase()}:${label}:${secret}:${keyHash}:${commitment}`
}

export const paymentKey = (commitment: bigint, txHash: string): string => `${commitment}:${txHash.toLowerCase()}`

function below<V>(m: Map<string, V>, height: number, block: (v: V) => number): Map<string, V> {
	return new Map([...m].filter(([, v]) => block(v) <= height))
}

/** New maps holding only the facts at or below `height`, the kept proven block a rollback returns to. */
export function factsThrough(f: TokenFacts, height: number): TokenFacts {
	const paidIn = new Map<bigint, Map<string, number>>()
	for (const [commitment, txs] of f.paidIn) {
		const kept = new Map([...txs].filter(([, block]) => block <= height))
		if (kept.size > 0) paidIn.set(commitment, kept)
	}
	return {
		shields: below(f.shields, height, (v) => v.at.block),
		openings: below(f.openings, height, (v) => v.at.block),
		payments: below(f.payments, height, (v) => v.block),
		paidIn,
	}
}

export const factCount = (f: TokenFacts): number => f.shields.size + f.openings.size + f.payments.size

/** Adds `staged` to `base`. Only a tick whose end check passed calls it, on the maps it commits. */
export function absorb(base: TokenFacts, staged: TokenFacts): void {
	for (const [k, v] of staged.shields) base.shields.set(k, v)
	for (const [k, v] of staged.openings) base.openings.set(k, v)
	for (const [k, v] of staged.payments) base.payments.set(k, v)
	for (const [commitment, txs] of staged.paidIn) {
		const into = base.paidIn.get(commitment) ?? new Map<string, number>()
		for (const [txHash, block] of txs) into.set(txHash, block)
		base.paidIn.set(commitment, into)
	}
}
