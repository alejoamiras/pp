import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import type { Anchoring } from "@pp/bridge-core/tx-effect"
import { aspLeaf, BN254_P } from "@pp/bridge-spec"
import { birthId, birthLabel, siloedBirthNullifier, siloedRequestCompletion, siloedRequestEphemeralNullifier } from "@pp/bridge-spec/birth"

export type BirthAnnouncement = { label: bigint; secret: bigint; owner: AztecAddress; amount: bigint }

export type ShieldDebited = { birthId: bigint; owner: AztecAddress; amount: bigint }

/**
 * A `RequestPaid` log: the commitment a payment completed, its payer and its amount, the x of the request's
 * ephemeral key, whose ECDH with the intake's address gives the label, and the intake the payment checked.
 */
export type PaidLog = { commitment: bigint; payer: AztecAddress; amount: bigint; ephX: bigint; intake: AztecAddress }

/** A paid log with the label this bot's intake derives from its `ephX`. */
export type LabelledLog = PaidLog & { label: bigint }

/** A `RequestPaid` event as the node's event endpoint reports it, which only points at a candidate payment. */
export type RequestPaid = PaidLog & { txHash: string; block: number }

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
	/** The transaction's position in its block, which orders births within a block; absent for one not in a block. */
	txIndex?: number
	nullifiers: bigint[]
	paid: PaidLog[]
	debits: ShieldDebited[]
	anchored: Anchoring
}

type OnChainFault = "above_pin" | "reverted" | Exclude<Anchoring, "ok">

/** `inconsistent`: an anchored receipt that contradicts itself or the block its event was found in. */
export type Refusal = OnChainFault | "inconsistent" | "invalid_fields" | "label_mismatch" | "no_debit" | "no_nullifier"

export type Verdict = { ok: true; leaf: bigint } | { ok: false; reason: Refusal }

const positioned = (tx: Receipt) => Number.isSafeInteger(tx.txIndex) && (tx.txIndex as number) >= 0

const sameHash = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

/**
 * Whether a verdict built on `tx` is a fact about the chain of the pin it was read against, so it may outlive
 * the tick: anchored at or below the pin, consistent, at a position in its block, and (when `at` is given) in the
 * block its event was found in.
 */
export function settled(pin: number, tx: Receipt, at?: Inclusion): tx is Receipt & { txIndex: number } {
	if (tx.block > pin || tx.anchored !== "ok" || !tx.consistent || !positioned(tx)) return false
	return at === undefined || (at.block === tx.block && (at.hash === undefined || sameHash(at.hash, tx.blockHash)))
}

/**
 * An anchored receipt that a later read could answer otherwise: its status disagrees, it names no position in its
 * block, or its event's block disagrees.
 */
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

/** `double_paid`: two payments of one commitment stand; `duplicate`: two standing payments derive one label. */
export type PaymentRefusal =
	| OnChainFault
	| "inconsistent"
	| "invalid_fields"
	| "no_completion"
	| "no_log"
	| "no_ephemeral"
	| "double_paid"
	| "duplicate"

const isField = (v: unknown) => typeof v === "bigint" && v >= 0n && v < BN254_P

export type PaymentVerdict<L extends PaidLog = PaidLog> = { ok: true; logs: L[] } | { ok: false; reason: PaymentRefusal }

/**
 * The `RequestPaid` logs `tx`, read against the pin, wrote for `commitment` under `intake` in its own effect, or
 * why it does not pay it. One transaction can pay several requests, so only the commitment matches a log. A log
 * under another intake is left out, never refused: that intake derives its label, and this one would derive a
 * label no note carries. Each log kept must come with the nullifier over its `ephX`, which pays a label once.
 * `at` is where the node's log query found the payment.
 */
export async function checkPayment(
	token: AztecAddress,
	intake: AztecAddress,
	pin: number,
	commitment: bigint,
	tx: Receipt,
	at?: Inclusion,
): Promise<PaymentVerdict> {
	const fault = onChain(pin, tx, at)
	if (fault) return { ok: false, reason: fault }
	if (!isField(commitment)) return { ok: false, reason: "invalid_fields" }
	if (!tx.nullifiers.includes(await siloedRequestCompletion({ token, commitment }))) return { ok: false, reason: "no_completion" }
	const logs = tx.paid.filter((p) => p.commitment === commitment)
	if (logs.length === 0) return { ok: false, reason: "no_log" }
	const ours = logs.filter((p) => p.intake.equals(intake))
	if (ours.some((p) => !isField(p.ephX))) return { ok: false, reason: "invalid_fields" }
	for (const p of ours) {
		if (!tx.nullifiers.includes(await siloedRequestEphemeralNullifier({ token, ephX: p.ephX }))) {
			return { ok: false, reason: "no_ephemeral" }
		}
	}
	return { ok: true, logs: ours }
}
