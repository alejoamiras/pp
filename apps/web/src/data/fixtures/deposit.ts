/**
 * The fixture deposit: the stack port's rules without a chain. Its amount checks, step order and approvals are the
 * stack's, and so is the deposit step's refusal once the allowance is no longer exactly the debit. Each step goes
 * out through the guarded wallet as the next one of its intent, and a step's effect lands in the world only once it
 * is done, or under the `UNCONFIRMED` fault: the mint on the balance, an approval on the allowance, the deposit as a
 * new pending note.
 */
import type { Address, Hash } from "viem"
import { BridgeFailure, providerCode, type UiCode } from "../errors"
import type { DepositPort, DepositQuote, DepositStep, DepositStepOutcome } from "../ports"
import { type Eip1193Provider, guardedProvider } from "../wallet/guarded-provider"
import { readGate, sendingWallet } from "./faults"
import { FIXTURE_ASSET } from "./seed"
import type { World } from "./world"

/** In the 6-decimal fixture asset: 1 at least, 1,000 at most, and a 0.5% fee. */
export const FIXTURE_DEPOSIT = {
	minAmount: 1_000_000n,
	maxValue: 1_000_000_000n,
	listCaps: { valueCap: 100_000_000_000n, labelCap: 2000 },
	feeBps: 50n,
} as const

interface Intent {
	readonly steps: readonly DepositStep[]
	readonly debit: bigint
	next: number
	open: boolean
	/** The deposit's note, once it landed. */
	commitment?: bigint
	/** The owner's next nonce right before the deposit's handoff, as the stack port reads it. */
	nonce?: number
}

const fail = (code: UiCode): never => {
	throw new BridgeFailure(code)
}

/** As pool-client's `exactApprovals`: none when the allowance is the debit, else the debit, after a zero reset on any other. */
const approvals = (allowance: bigint, debit: bigint): bigint[] => (allowance === debit ? [] : allowance === 0n ? [debit] : [0n, debit])

function applyStep(w: World, step: DepositStep, intent: Intent): void {
	const note = step.kind === "deposit" ? { commitment: BigInt(w.nextHex(31)), label: BigInt(w.nextHex(31)) } : null
	if (note) intent.commitment = note.commitment
	w.update((s) => {
		s.l1Block++
		s.ownerMined = (s.ownerMined ?? 0) + 1
		const asset = s.poolAsset ?? { balance: 0n, allowance: 0n }
		if (step.kind === "mint") asset.balance += step.amount
		if (step.kind === "approve") asset.allowance = step.amount
		if (note) {
			asset.balance -= intent.debit
			asset.allowance -= intent.debit
			s.notes.push({ ...note, value: step.amount, status: "pending" })
		}
		s.poolAsset = asset
	})
}

/**
 * Up to a step's send, each refusal sending nothing: another chain, then a held handoff, then, as the stack port's last
 * read before its wallet, a deposit step once the allowance is not exactly the debit.
 */
async function beforeSend(w: World, step: DepositStep, intent: Intent): Promise<void> {
	if (w.s.walletChain !== w.s.chainId) fail("CHAIN_MISMATCH")
	await w.until(() => !w.s.handoffsHeld)
	if (step.kind === "deposit" && (w.s.poolAsset?.allowance ?? 0n) !== intent.debit) fail("DEPOSIT_ALLOWANCE_CHANGED")
}

type Ctx = { w: World; provider: Eip1193Provider; owner: Address }

/** The step's hash, or `null` when the send failed past the handoff and may have gone out. */
async function send(c: Ctx, fault: string | null, handoff: () => void): Promise<Hash | null> {
	const held = () => c.w.until(() => !c.w.s.depositsHeld)
	const wallet = guardedProvider(sendingWallet(c.provider, fault, c.w.takeHang("send"), held), handoff)
	try {
		return (await wallet.request({ method: "eth_sendTransaction", params: [{ from: c.owner, to: FIXTURE_ASSET }] })) as Hash
	} catch (err) {
		// The guard's refusal and the wallet's no are both 4001 and sent nothing; anything else may have.
		if (providerCode(err) === 4001) throw err
		return null
	}
}

/** A sent step's outcome under the send fault; `PENDING` leaves its hash waiting, `SPED_UP` a replacement's instead. */
function sent(w: World, fault: string | null, hash: Hash, step: DepositStep, intent: Intent): DepositStepOutcome {
	if (fault === "PENDING" || fault === "SPED_UP") {
		const waiting = fault === "PENDING" ? hash : (w.nextHex(32) as Hash)
		w.update((s) => {
			s.pendingTxs = [...(s.pendingTxs ?? []), waiting]
		})
		return { status: "uncertain", txHash: hash }
	}
	if (fault === "UNCONFIRMED") {
		applyStep(w, step, intent)
		return { status: "uncertain", txHash: hash }
	}
	if (fault === "REVERTED") {
		w.update((s) => {
			s.l1Block++
			s.ownerMined = (s.ownerMined ?? 0) + 1
		})
		return { status: "failed", code: "DEPOSIT_STEP_REVERTED", txHash: hash }
	}
	applyStep(w, step, intent)
	intent.open = ++intent.next < intent.steps.length
	return { status: "done", txHash: hash }
}

export function fixtureDeposit(c: Ctx, live: () => void): DepositPort {
	const { w } = c
	const intents = new Map<string, Intent>()
	async function quote(value: bigint): Promise<DepositQuote> {
		live()
		if (typeof value !== "bigint" || value <= 0n) fail("DEPOSIT_AMOUNT_INVALID")
		if (value > FIXTURE_DEPOSIT.maxValue) fail("DEPOSIT_ABOVE_MAXIMUM")
		if (value < FIXTURE_DEPOSIT.minAmount) fail("DEPOSIT_BELOW_MINIMUM")
		const fee = (value * FIXTURE_DEPOSIT.feeBps) / 10_000n
		const balance = w.s.poolAsset?.balance ?? 0n
		return { value, fee, debit: value + fee, balance, shortfall: value + fee > balance ? value + fee - balance : 0n }
	}
	async function landed(intentId: string): Promise<boolean> {
		live()
		const intent = intents.get(intentId) ?? fail("DEPOSIT_STEP_REFUSED")
		await readGate(w, "landed")
		return intent.commitment !== undefined && w.s.notes.some((n) => n.commitment === intent.commitment)
	}
	return {
		token: FIXTURE_ASSET,
		maxValue: FIXTURE_DEPOSIT.maxValue,
		listCaps: FIXTURE_DEPOSIT.listCaps,
		quote,
		async prepare(value) {
			const q = await quote(value)
			const fault = w.takeFault("prove")
			if (fault !== null) fail(fault as UiCode)
			const kinds: (readonly [DepositStep["kind"], bigint])[] = [
				...(q.shortfall > 0n ? [["mint", q.shortfall] as const] : []),
				...approvals(w.s.poolAsset?.allowance ?? 0n, q.debit).map((a) => ["approve", a] as const),
				["deposit", value],
			]
			const id = w.nextHex(16)
			const steps = kinds.map(([kind, amount], i) => ({ id: `${id}.${i}`, kind, amount }))
			intents.set(id, { steps, debit: q.debit, next: 0, open: true })
			return { id, value, fee: q.fee, debit: q.debit, steps }
		},
		async run(intentId, stepId, handoff): Promise<DepositStepOutcome> {
			live()
			const intent = intents.get(intentId)
			const step = intent?.open ? intent.steps[intent.next] : undefined
			if (!intent || !step || step.id !== stepId) return fail("DEPOSIT_STEP_REFUSED")
			intent.open = false
			await beforeSend(w, step, intent)
			if (step.kind === "deposit") intent.nonce = (w.s.ownerMined ?? 0) + (w.s.pendingTxs?.length ?? 0)
			const fault = w.takeFault("send")
			const hash = await send(c, fault, handoff)
			return hash === null ? { status: "uncertain" } : sent(w, fault, hash, step, intent)
		},
		landed,
		/** The owner sends only deposit steps here, so any transaction the read endpoint holds pending is one of them. */
		async seek(intentId) {
			if (await landed(intentId)) return "landed"
			if ((w.s.pendingTxs?.length ?? 0) > 0) return "waiting"
			const nonce = intents.get(intentId)?.nonce
			return nonce !== undefined && (w.s.ownerMined ?? 0) > nonce ? "absent" : "unmined"
		},
	}
}
