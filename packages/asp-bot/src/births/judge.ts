import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import {
	checkBirth,
	checkOpening,
	checkPayment,
	type Inclusion,
	type PaymentVerdict,
	type Receipt,
	type RequestRefusal,
	requestFieldsValid,
	settled,
	type Verdict,
} from "./check"
import { paymentKey, requestKey, shieldKey, type TokenFacts } from "./kept"
import type { BirthPin, FoundBirth, FoundRequest } from "./source"

/**
 * A judgment, or `pending` when its read failed or never started. `unresolved`: the answers it rests on
 * disagree, so it holds for this tick only; a kept verdict that the PXE now contradicts stands, unresolved.
 */
export type Outcome<V> = { verdict: V; unresolved: boolean } | { pending: unknown }

export type ShieldView = { txHash: string; outcome: Outcome<Verdict> }

export type PaymentView = { txHash: string; outcome: Outcome<PaymentVerdict> }

/** `opening` is absent when the request was not judged: its fields are invalid, or no payment names it. */
export type RequestView = {
	found: FoundRequest
	valid: boolean
	candidates: number
	opening?: Outcome<RequestRefusal | null>
	payments: PaymentView[]
}

/** What one tick knows of one token before judging: the kept facts, and what this tick found and stages. */
export type TokenTick = {
	token: AztecAddress
	facts: TokenFacts
	staged: TokenFacts
	births: FoundBirth[]
	requests: FoundRequest[]
}

/** `receipt` reads each transaction once per tick and token, anchored against `pin`. */
export type JudgeContext = { intake: AztecAddress; pin: BirthPin; receipt(txHash: string): Promise<Receipt> }

/** An event as this tick sees it: `split` when its copies disagree on its block, `omitted` when only kept facts hold it. */
type Item<F> = { key: string; found: F; at: Required<Inclusion>; split: boolean; omitted: boolean }

const sameAt = (a: Required<Inclusion>, b: Required<Inclusion>) => a.block === b.block && a.hash.toLowerCase() === b.hash.toLowerCase()

// No anchored receipt sits at block -1, so a verdict judged there is never final.
const NOWHERE: Required<Inclusion> = { block: -1, hash: "" }
const where = (i: Item<unknown>) => (i.split ? NOWHERE : i.at)

function gather<F extends { at: Required<Inclusion> }>(found: F[], key: (f: F) => string): Map<string, Item<F>> {
	const items = new Map<string, Item<F>>()
	for (const f of found) {
		const k = key(f)
		const seen = items.get(k)
		if (!seen) items.set(k, { key: k, found: f, at: f.at, split: false, omitted: false })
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

function shieldOutcome(c: JudgeContext, t: TokenTick, i: Item<FoundBirth>): Promise<Outcome<Verdict>> {
	const kept = t.facts.shields.get(i.key)
	if (kept) return Promise.resolve({ verdict: kept.verdict, unresolved: i.split || !sameAt(kept.at, i.at) })
	return judged(async () => {
		const tx = await c.receipt(i.found.txHash)
		const verdict = await checkBirth(t.token, c.pin.number, i.found.event, tx, where(i))
		const final = settled(c.pin.number, tx, where(i))
		if (final) t.staged.shields.set(i.key, { verdict, at: i.at, txHash: i.found.txHash })
		return { verdict, final }
	})
}

function openingOutcome(c: JudgeContext, t: TokenTick, i: Item<FoundRequest>): Promise<Outcome<RequestRefusal | null>> {
	const kept = t.facts.openings.get(i.key)
	if (kept) return Promise.resolve({ verdict: kept.verdict, unresolved: i.omitted || i.split || !sameAt(kept.at, i.at) })
	return judged(async () => {
		const tx = await c.receipt(i.found.txHash)
		const verdict = await checkOpening(t.token, c.intake, c.pin.number, i.found.event, tx, where(i))
		const final = settled(c.pin.number, tx, where(i))
		if (final) t.staged.openings.set(i.key, { verdict, at: i.at, found: i.found })
		return { verdict, final }
	})
}

type Pay = (commitment: bigint, txHash: string, block: number) => Promise<Outcome<PaymentVerdict>>

/** Judges each candidate payment once per tick, however many openings name its commitment. */
function payments(c: JudgeContext, t: TokenTick): Pay {
	const memo = new Map<string, Promise<Outcome<PaymentVerdict>>>()
	const judge = (commitment: bigint, txHash: string, block: number, key: string): Promise<Outcome<PaymentVerdict>> => {
		const kept = t.facts.payments.get(key)
		if (kept) return Promise.resolve({ verdict: kept.verdict, unresolved: false })
		return judged(async () => {
			const tx = await c.receipt(txHash)
			const verdict = await checkPayment(t.token, c.pin.number, commitment, tx, { block })
			const final = settled(c.pin.number, tx, { block })
			if (final) t.staged.payments.set(key, { verdict, block })
			return { verdict, final }
		})
	}
	return (commitment, txHash, block) => {
		const key = paymentKey(commitment, txHash)
		const outcome = memo.get(key) ?? judge(commitment, txHash, block, key)
		memo.set(key, outcome)
		return outcome
	}
}

/** Reads a request's opening only once a payment names it, and its payments only once its opening stands. */
async function requestView(c: JudgeContext, t: TokenTick, i: Item<FoundRequest>, pay: Pay): Promise<RequestView> {
	const { commitment } = i.found.event
	const candidates = new Map([...(t.facts.paidIn.get(commitment) ?? []), ...(t.staged.paidIn.get(commitment) ?? [])])
	const view: RequestView = { found: i.found, valid: requestFieldsValid(i.found.event), candidates: candidates.size, payments: [] }
	if (!view.valid || candidates.size === 0) return view
	const opening = await openingOutcome(c, t, i)
	view.opening = opening
	if ("pending" in opening || opening.verdict !== null) return view
	view.payments = await Promise.all(
		[...candidates].map(async ([txHash, block]) => ({ txHash, outcome: await pay(commitment, txHash, block) })),
	)
	return view
}

/**
 * Judges every event the PXE returned and every kept one it did not, which stands but counts as unresolved.
 * Final verdicts go to `t.staged`; `t.facts` is only read. Never throws: a failed judgment is pending.
 */
export async function judgeToken(c: JudgeContext, t: TokenTick): Promise<{ shields: ShieldView[]; requests: RequestView[] }> {
	const births = gather(t.births, shieldKey)
	const requests = gather(t.requests, requestKey)
	const omitted: ShieldView[] = []
	for (const [k, kept] of t.facts.shields) {
		if (!births.has(k)) omitted.push({ txHash: kept.txHash, outcome: { verdict: kept.verdict, unresolved: true } })
	}
	for (const [k, kept] of t.facts.openings) {
		if (!requests.has(k)) requests.set(k, { key: k, found: kept.found, at: kept.at, split: false, omitted: true })
	}
	const pay = payments(c, t)
	const [shields, views] = await Promise.all([
		Promise.all([...births.values()].map(async (i) => ({ txHash: i.found.txHash, outcome: await shieldOutcome(c, t, i) }))),
		Promise.all([...requests.values()].map((i) => requestView(c, t, i, pay))),
	])
	return { shields: [...shields, ...omitted], requests: views }
}
