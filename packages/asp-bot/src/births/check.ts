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

/**
 * A transaction as the node shows it now. A transaction not yet in a block has `block` = Infinity. `paid`
 * holds the `RequestPaid` logs the token wrote in the transaction's own effect. `anchored` is set only on a
 * receipt read against a pin.
 */
export type Receipt = { success: boolean; block: number; nullifiers: bigint[]; paid: PaidLog[]; anchored?: Anchoring }

/** A shield's transaction; `debits` holds only events the token emitted. */
export type BirthTx = { success: boolean; block: number; nullifiers: bigint[]; debits: ShieldDebited[] }

export type Refusal = "above_pin" | "reverted" | "invalid_fields" | "label_mismatch" | "no_debit" | "no_nullifier"

export type Verdict = { ok: true; leaf: bigint } | { ok: false; reason: Refusal }

/** `tx` must be the announcement's own transaction. */
export async function checkBirth(token: AztecAddress, pin: number, a: BirthAnnouncement, tx: BirthTx): Promise<Verdict> {
	if (tx.block > pin) return { ok: false, reason: "above_pin" }
	if (!tx.success) return { ok: false, reason: "reverted" }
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
	| "above_pin"
	| "reverted"
	| Exclude<Anchoring, "ok">
	| "invalid_fields"
	| "label_mismatch"
	| "no_nullifier"
	| "no_validity"
	| "double_paid"
	| "duplicate"

export type PaymentRefusal = "reverted" | Exclude<Anchoring, "ok"> | "no_completion" | "no_log"

const isField = (v: unknown) => typeof v === "bigint" && v >= 0n && v < BN254_P

/** Whether every announced field is a field element; one that is not must never reach a hash or a log. */
export const requestFieldsValid = (a: RequestAnnouncement): boolean =>
	isField(a.label) && isField(a.secret) && isField(a.keyHash) && isField(a.commitment)

function onChain(pin: number, tx: Receipt): "above_pin" | "reverted" | Exclude<Anchoring, "ok"> | null {
	if (tx.block > pin) return "above_pin"
	if (!tx.success) return "reverted"
	if (tx.anchored !== "ok") return tx.anchored ?? "not_ancestor"
	return null
}

/** Why `tx`, `a`'s own transaction read against the pin, does not open the request `a` names for `intake`. */
export async function checkOpening(
	token: AztecAddress,
	intake: AztecAddress,
	pin: number,
	a: RequestAnnouncement,
	tx: Receipt,
): Promise<RequestRefusal | null> {
	const fault = onChain(pin, tx)
	if (fault) return fault
	let label: bigint
	let nullifiers: [bigint, bigint]
	try {
		label = requestLabel({ token, birthSecret: a.secret })
		nullifiers = await Promise.all([
			siloedRequestNullifier({ token, birthSecret: a.secret }),
			siloedRequestValidity({ token, commitment: a.commitment, keyHash: a.keyHash, intake }),
		])
	} catch {
		return "invalid_fields"
	}
	if (label !== a.label) return "label_mismatch"
	if (!tx.nullifiers.includes(nullifiers[0])) return "no_nullifier"
	if (!tx.nullifiers.includes(nullifiers[1])) return "no_validity"
	return null
}

export type PaymentVerdict = { ok: true; logs: PaidLog[] } | { ok: false; reason: PaymentRefusal | "above_pin" }

/**
 * The `RequestPaid` logs `tx`, read against the pin, wrote for `commitment` in its own effect, or why it does
 * not pay it. One transaction can pay several requests, so only the commitment matches a log.
 */
export async function checkPayment(token: AztecAddress, pin: number, commitment: bigint, tx: Receipt): Promise<PaymentVerdict> {
	const fault = onChain(pin, tx)
	if (fault) return { ok: false, reason: fault }
	if (!tx.nullifiers.includes(await siloedRequestCompletion({ token, commitment }))) return { ok: false, reason: "no_completion" }
	const logs = tx.paid.filter((p) => p.commitment === commitment)
	return logs.length > 0 ? { ok: true, logs } : { ok: false, reason: "no_log" }
}
