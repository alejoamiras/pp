import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import {
	checkBirth,
	checkPayment,
	type Inclusion,
	type LabelledLog,
	type PaymentVerdict,
	type Receipt,
	settled,
	type Verdict,
} from "./check"
import { paymentKey, shieldKey, type TokenFacts } from "./kept"
import type { BirthPin, FoundBirth } from "./source"

/**
 * A judgment, or `pending` when its read failed or never started. `unresolved`: the answers it rests on
 * disagree, so it holds for this tick only; a kept verdict that the PXE now contradicts stands, unresolved.
 */
export type Outcome<V> = { verdict: V; unresolved: boolean } | { pending: unknown }

export type ShieldView = { txHash: string; outcome: Outcome<Verdict> }

export type PaymentView = { txHash: string; outcome: Outcome<PaymentVerdict<LabelledLog>> }

/**
 * One commitment, every candidate payment the node's log query placed on it, and the `E.x`s named by the query's
 * page or by a judged payment's own logs, so a page that misreports one still groups the payments that share it.
 */
export type RequestView = { commitment: bigint; ephXs: bigint[]; payments: PaymentView[] }

/** What one tick knows of one token before judging: the kept facts, and what this tick found and stages. */
export type TokenTick = {
	token: AztecAddress
	facts: TokenFacts
	staged: TokenFacts
	births: FoundBirth[]
}

/**
 * `receipt` reads each transaction once per tick and token, anchored against `pin`; `label` derives a request's
 * label from its `ephX` through the intake's PXE.
 */
export type JudgeContext = {
	intake: AztecAddress
	pin: BirthPin
	receipt(txHash: string): Promise<Receipt>
	label(ephX: bigint): Promise<bigint>
}

/** A shield as this tick sees it: `split` when its copies disagree on its block. */
type Item = { key: string; found: FoundBirth; at: Required<Inclusion>; split: boolean }

const sameAt = (a: Required<Inclusion>, b: Required<Inclusion>) => a.block === b.block && a.hash.toLowerCase() === b.hash.toLowerCase()

// No anchored receipt sits at block -1, so a verdict judged there is never final.
const NOWHERE: Required<Inclusion> = { block: -1, hash: "" }

function gather(found: FoundBirth[]): Map<string, Item> {
	const items = new Map<string, Item>()
	for (const f of found) {
		const k = shieldKey(f)
		const seen = items.get(k)
		if (!seen) items.set(k, { key: k, found: f, at: f.at, split: false })
		else if (!sameAt(seen.at, f.at)) seen.split = true
	}
	return items
}

async function judged<V>(judge: () => Promise<{ verdict: V; final: boolean }>): Promise<Outcome<V>> {
	try {
		const { verdict, final } = await judge()
		return { verdict, unresolved: !final }
	} catch (pending) {
		return { pending }
	}
}

function shieldOutcome(c: JudgeContext, t: TokenTick, i: Item): Promise<Outcome<Verdict>> {
	const kept = t.facts.shields.get(i.key)
	if (kept) return Promise.resolve({ verdict: kept.verdict, unresolved: i.split || !sameAt(kept.at, i.at) })
	const at = i.split ? NOWHERE : i.at
	return judged(async () => {
		const tx = await c.receipt(i.found.txHash)
		const verdict = await checkBirth(t.token, c.pin.number, i.found.event, tx, at)
		const final = settled(c.pin.number, tx, at)
		if (final) t.staged.shields.set(i.key, { verdict, at: i.at, txHash: i.found.txHash })
		return { verdict, final }
	})
}

/** `verdict` with each kept log's label, as the intake derives it from the log's `ephX`. */
async function labelled(c: JudgeContext, verdict: PaymentVerdict): Promise<PaymentVerdict<LabelledLog>> {
	if (!verdict.ok) return verdict
	return { ok: true, logs: await Promise.all(verdict.logs.map(async (log) => ({ ...log, label: await c.label(log.ephX) }))) }
}

function paymentOutcome(c: JudgeContext, t: TokenTick, commitment: bigint, txHash: string, block: number) {
	const key = paymentKey(commitment, txHash)
	const kept = t.facts.payments.get(key)
	if (kept) return Promise.resolve({ verdict: kept.verdict, unresolved: false })
	return judged(async () => {
		const tx = await c.receipt(txHash)
		const verdict = await labelled(c, await checkPayment(t.token, c.intake, c.pin.number, commitment, tx, { block }))
		const final = settled(c.pin.number, tx, { block })
		if (final) t.staged.payments.set(key, { verdict, block })
		return { verdict, final }
	})
}

/**
 * Judges every shield the PXE returned and every kept one it did not, which stands but counts as unresolved, and
 * every candidate payment, kept or found this tick. Final verdicts go to `t.staged`; `t.facts` is only read.
 * Never throws: a failed judgment is pending.
 */
export async function judgeToken(c: JudgeContext, t: TokenTick): Promise<{ shields: ShieldView[]; requests: RequestView[] }> {
	const births = gather(t.births)
	const omitted: ShieldView[] = []
	for (const [k, kept] of t.facts.shields) {
		if (!births.has(k)) omitted.push({ txHash: kept.txHash, outcome: { verdict: kept.verdict, unresolved: true } })
	}
	const commitments = new Set([...t.facts.paidIn.keys(), ...t.staged.paidIn.keys()])
	const [shields, requests] = await Promise.all([
		Promise.all([...births.values()].map(async (i) => ({ txHash: i.found.txHash, outcome: await shieldOutcome(c, t, i) }))),
		Promise.all(
			[...commitments].map(async (commitment) => {
				const candidates = new Map([...(t.facts.paidIn.get(commitment) ?? []), ...(t.staged.paidIn.get(commitment) ?? [])])
				const payments = await Promise.all(
					[...candidates].map(async ([txHash, { block }]) => ({
						txHash,
						outcome: await paymentOutcome(c, t, commitment, txHash, block),
					})),
				)
				const logged = payments.flatMap(({ outcome }) => ("verdict" in outcome && outcome.verdict.ok ? outcome.verdict.logs : []))
				const ephXs = new Set([...[...candidates.values()].map((x) => x.ephX), ...logged.map((l) => l.ephX)])
				return { commitment, ephXs: [...ephXs], payments }
			}),
		),
	])
	return { shields: [...shields, ...omitted], requests }
}
