import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf, BN254_P } from "@pp/bridge-spec"
import {
	birthId,
	birthLabel,
	requestLabel,
	siloedBirthNullifier,
	siloedRequestCompletion,
	siloedRequestNullifier,
	siloedRequestValidity,
} from "@pp/bridge-spec/birth"

export type BirthAnnouncement = { label: bigint; secret: bigint; owner: AztecAddress; amount: bigint }

export type ShieldDebited = { birthId: bigint; owner: AztecAddress; amount: bigint }

export type RequestAnnouncement = { label: bigint; secret: bigint; keyHash: bigint; commitment: bigint }

/** A `RequestPaid` log: the commitment a payment completed, its payer and its amount. */
export type PaidLog = { commitment: bigint; payer: AztecAddress; amount: bigint }

/** A `RequestPaid` event as the node's event endpoint reports it, which only points at a candidate payment. */
export type RequestPaid = PaidLog & { txHash: string; block: number }

/** Whether a transaction's effect is in its block, and that block is the scan's pin or one of its ancestors. */
export type Anchoring = "ok" | "not_ancestor" | "not_in_block"

/** The block an event was found in, as its finder reports it: the PXE gives its hash, the node's log query only its number. */
export type Inclusion = { block: number; hash?: string }

/**
 * A transaction as the node shows it now, read against a pin. A transaction not yet in a block has `block` =
 * Infinity. `nullifiers`, `paid` (`RequestPaid`) and `debits` (`ShieldDebited`) come from the transaction's own
 * effect, the logs only for one token. `consistent` is false when the receipt's execution result and the
 * effect's revert code disagree; `success` needs both.
 */
export type Receipt = {
	success: boolean
	consistent: boolean
	block: number
	blockHash?: string
	nullifiers: bigint[]
	paid: PaidLog[]
	debits: ShieldDebited[]
	anchored: Anchoring
}

type OnChainFault = "above_pin" | "reverted" | Exclude<Anchoring, "ok">

/** `inconsistent`: an anchored receipt that contradicts itself or the block its event was found in. */
export type Refusal = OnChainFault | "inconsistent" | "invalid_fields" | "label_mismatch" | "no_debit" | "no_nullifier"

export type Verdict = { ok: true; leaf: bigint } | { ok: false; reason: Refusal }

const sameHash = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

/**
 * Whether a verdict built on `tx` is a fact about the chain of the pin it was read against, so it may outlive
 * the tick: anchored at or below the pin, consistent, and (when `at` is given) in the block its event was found in.
 */
export function settled(pin: number, tx: Receipt, at?: Inclusion): boolean {
	if (tx.block > pin || tx.anchored !== "ok" || !tx.consistent) return false
	return at === undefined || (at.block === tx.block && (at.hash === undefined || sameHash(at.hash, tx.blockHash)))
}

/** An anchored receipt that a later read could answer otherwise: its status disagrees, or so does its event's block. */
function inconsistent(pin: number, tx: Receipt, at?: Inclusion): boolean {
	return tx.block <= pin && tx.anchored === "ok" && !settled(pin, tx, at)
}

function onChain(pin: number, tx: Receipt, at?: Inclusion): OnChainFault | "inconsistent" | null {
	if (tx.block > pin) return "above_pin"
	if (tx.anchored !== "ok") return tx.anchored
	if (inconsistent(pin, tx, at)) return "inconsistent"
	if (!tx.success) return "reverted"
	return null
}

/** `tx` must be the announcement's own transaction, read against the pin; `at` is where the PXE found the announcement. */
export async function checkBirth(token: AztecAddress, pin: number, a: BirthAnnouncement, tx: Receipt, at?: Inclusion): Promise<Verdict> {
	const fault = onChain(pin, tx, at)
	if (fault) return { ok: false, reason: fault }
	let label: bigint
	try {
		label = birthLabel({ token, owner: a.owner, amount: a.amount, birthSecret: a.secret })
	} catch {
		// Its range errors can echo the amount; a verdict carries only a reason.
		return { ok: false, reason: "invalid_fields" }
	}
	if (label !== a.label) return { ok: false, reason: "label_mismatch" }
	const id = birthId({ label, birthSecret: a.secret })
	const debited = tx.debits.some((d) => d.birthId === id && d.owner.equals(a.owner) && d.amount === a.amount)
	if (!debited) return { ok: false, reason: "no_debit" }
	const nullifier = await siloedBirthNullifier({ token, owner: a.owner, birthSecret: a.secret })
	if (!tx.nullifiers.includes(nullifier)) return { ok: false, reason: "no_nullifier" }
	return { ok: true, leaf: aspLeaf(label) }
}

export type RequestRefusal =
	| OnChainFault
	| "inconsistent"
	| "invalid_fields"
	| "label_mismatch"
	| "no_nullifier"
	| "no_validity"
	| "double_paid"
	| "duplicate"

export type PaymentRefusal = OnChainFault | "inconsistent" | "no_completion" | "no_log"

const isField = (v: unknown) => typeof v === "bigint" && v >= 0n && v < BN254_P

/** Whether every announced field is a field element; one that is not must never reach a hash or a log. */
export const requestFieldsValid = (a: RequestAnnouncement): boolean =>
	isField(a.label) && isField(a.secret) && isField(a.keyHash) && isField(a.commitment)

/**
 * Why `tx`, `a`'s own transaction read against the pin, does not open the request `a` names for `intake`.
 * `a`'s fields must pass `requestFieldsValid`, which covers every range the hashes check; a hash call that still
 * fails throws, so the caller can retry.
 */
export async function checkOpening(
	token: AztecAddress,
	intake: AztecAddress,
	pin: number,
	a: RequestAnnouncement,
	tx: Receipt,
	at?: Inclusion,
): Promise<RequestRefusal | null> {
	const fault = onChain(pin, tx, at)
	if (fault) return fault
	if (requestLabel({ token, birthSecret: a.secret }) !== a.label) return "label_mismatch"
	const [nullifier, validity] = await Promise.all([
		siloedRequestNullifier({ token, birthSecret: a.secret }),
		siloedRequestValidity({ token, commitment: a.commitment, keyHash: a.keyHash, intake }),
	])
	if (!tx.nullifiers.includes(nullifier)) return "no_nullifier"
	if (!tx.nullifiers.includes(validity)) return "no_validity"
	return null
}

export type PaymentVerdict = { ok: true; logs: PaidLog[] } | { ok: false; reason: PaymentRefusal }

/**
 * The `RequestPaid` logs `tx`, read against the pin, wrote for `commitment` in its own effect, or why it does
 * not pay it. One transaction can pay several requests, so only the commitment matches a log. `at` is where
 * the node's log query found the payment.
 */
export async function checkPayment(
	token: AztecAddress,
	pin: number,
	commitment: bigint,
	tx: Receipt,
	at?: Inclusion,
): Promise<PaymentVerdict> {
	const fault = onChain(pin, tx, at)
	if (fault) return { ok: false, reason: fault }
	if (!tx.nullifiers.includes(await siloedRequestCompletion({ token, commitment }))) return { ok: false, reason: "no_completion" }
	const logs = tx.paid.filter((p) => p.commitment === commitment)
	return logs.length > 0 ? { ok: true, logs } : { ok: false, reason: "no_log" }
}
