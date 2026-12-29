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
import type { Place } from "./order"
import type { BirthPin, FoundBirth } from "./source"

/**
 * A judgment, or `pending` when its read failed or never started. `unresolved`: the answers it rests on
 * disagree, so it holds for this tick only; a kept verdict that the PXE now contradicts stands, unresolved.
 */
export type Outcome<V> = { verdict: V; unresolved: boolean } | { pending: unknown }

/**
 * `final`: kept, or judged this tick on a settled receipt, so a later tick reaches the same verdict. `place` is where
 * the event sits: its receipt's block and position once final; for one not final, the lowest block the finder or its
 * receipt names.
 */
type Judged<V> = { txHash: string; outcome: Outcome<V>; place: Place; final: boolean }

export type ShieldView = Judged<Verdict>

export type PaymentView = Judged<PaymentVerdict<LabelledLog>>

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

/** A shield as this tick sees it: `split` when its copies disagree on its block, `low` the lowest of their blocks. */
type Item = { key: string; found: FoundBirth; at: Required<Inclusion>; split: boolean; low: number }

const sameAt = (a: Required<Inclusion>, b: Required<Inclusion>) => a.block === b.block && a.hash.toLowerCase() === b.hash.toLowerCase()

// No anchored receipt sits at block -1, so a verdict judged there is never final.
const NOWHERE: Required<Inclusion> = { block: -1, hash: "" }

function gather(found: FoundBirth[]): Map<string, Item> {
	const items = new Map<string, Item>()
	for (const f of found) {
		const k = shieldKey(f)
		const seen = items.get(k)
		if (!seen) items.set(k, { key: k, found: f, at: f.at, split: false, low: f.at.block })
		else if (!sameAt(seen.at, f.at)) {
			seen.split = true
			seen.low = Math.min(seen.low, f.at.block)
		}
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

const isFinal = (o: Outcome<unknown>) => "verdict" in o && !o.unresolved

/** Where a judgment not final may sit: the lower of the finder's block and its receipt's, Infinity for one not in a block. */
const openPlace = (found: number, tx: Receipt): Place => ({ block: Math.min(found, tx.block), txIndex: 0 })

async function shieldView(c: JudgeContext, t: TokenTick, i: Item): Promise<ShieldView> {
	const txHash = i.found.txHash
	const kept = t.facts.shields.get(i.key)
	if (kept) {
		const outcome = { verdict: kept.verdict, unresolved: i.split || !sameAt(kept.at, i.at) }
		return { txHash, outcome, place: { block: kept.at.block, txIndex: kept.txIndex }, final: true }
	}
	const at = i.split ? NOWHERE : i.at
	let place: Place = { block: i.low, txIndex: 0 }
	const outcome = await judged(async () => {
		const tx = await c.receipt(txHash)
		place = openPlace(i.low, tx)
		const verdict = await checkBirth(t.token, c.pin.number, i.found.event, tx, at)
		if (!settled(c.pin.number, tx, at)) return { verdict, final: false }
		place = { block: tx.block, txIndex: tx.txIndex }
		t.staged.shields.set(i.key, { verdict, at: i.at, txHash, txIndex: tx.txIndex })
		return { verdict, final: true }
	})
	return { txHash, outcome, place, final: isFinal(outcome) }
}

/** `verdict` with each kept log's label, as the intake derives it from the log's `ephX`. */
async function labelled(c: JudgeContext, verdict: PaymentVerdict): Promise<PaymentVerdict<LabelledLog>> {
	if (!verdict.ok) return verdict
	return { ok: true, logs: await Promise.all(verdict.logs.map(async (log) => ({ ...log, label: await c.label(log.ephX) }))) }
}

async function paymentView(c: JudgeContext, t: TokenTick, commitment: bigint, txHash: string, block: number): Promise<PaymentView> {
	const key = paymentKey(commitment, txHash)
	const kept = t.facts.payments.get(key)
	if (kept) {
		return {
			txHash,
			outcome: { verdict: kept.verdict, unresolved: false },
			place: { block: kept.block, txIndex: kept.txIndex },
			final: true,
		}
	}
	let place: Place = { block, txIndex: 0 }
	const outcome = await judged(async () => {
		const tx = await c.receipt(txHash)
		place = openPlace(block, tx)
		const verdict = await labelled(c, await checkPayment(t.token, c.intake, c.pin.number, commitment, tx, { block }))
		if (!settled(c.pin.number, tx, { block })) return { verdict, final: false }
		place = { block: tx.block, txIndex: tx.txIndex }
		t.staged.payments.set(key, { verdict, block, txIndex: tx.txIndex })
		return { verdict, final: true }
	})
	return { txHash, outcome, place, final: isFinal(outcome) }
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
		if (births.has(k)) continue
		const place = { block: kept.at.block, txIndex: kept.txIndex }
		omitted.push({ txHash: kept.txHash, outcome: { verdict: kept.verdict, unresolved: true }, place, final: true })
	}
	const commitments = new Set([...t.facts.paidIn.keys(), ...t.staged.paidIn.keys()])
	const [shields, requests] = await Promise.all([
		Promise.all([...births.values()].map((i) => shieldView(c, t, i))),
		Promise.all(
			[...commitments].map(async (commitment) => {
				const candidates = new Map([...(t.facts.paidIn.get(commitment) ?? []), ...(t.staged.paidIn.get(commitment) ?? [])])
				const payments = await Promise.all(
					[...candidates].map(([txHash, { block }]) => paymentView(c, t, commitment, txHash, block)),
				)
				const logged = payments.flatMap(({ outcome }) => ("verdict" in outcome && outcome.verdict.ok ? outcome.verdict.logs : []))
				const ephXs = new Set([...[...candidates.values()].map((x) => x.ephX), ...logged.map((l) => l.ephX)])
				return { commitment, ephXs: [...ephXs], payments }
			}),
		),
	])
	return { shields: [...shields, ...omitted], requests }
}
