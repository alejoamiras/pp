import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf } from "@pp/bridge-spec"
import { checkOpening, checkPayment, type PaidLog, type Receipt, requestFieldsValid } from "./check"
import type { BirthPin, BirthSource, FoundRequest } from "./reader"

/** A request whose opening and single payment stand as of the pin, with the payer and amount the ASP's policy sees. */
export type Admitted = { leaf: bigint; label: bigint; commitment: bigint; opening: string; payment: PaidLog & { txHash: string } }

/** Logs a refusal by its transaction hash and reason only. */
export type Refuse = (event: "request_refused" | "payment_refused", txHash: string, reason: string) => void

type Scan = {
	src: BirthSource
	token: AztecAddress
	intake: AztecAddress
	pin: BirthPin
	refuse: Refuse
	receipt(txHash: string): Promise<Receipt>
}

/**
 * One token's paid requests that stand as of `pin` for `intake`. Payments are read first, so an unpaid
 * request costs one PXE event and no receipt read; it stays pending and is not logged.
 */
export async function scanRequests(
	src: BirthSource,
	token: AztecAddress,
	intake: AztecAddress,
	pin: BirthPin,
	refuse: Refuse,
): Promise<Admitted[]> {
	const paidIn = new Map<bigint, Set<string>>()
	for (const p of await src.payments(token, pin.number)) paidIn.set(p.commitment, (paidIn.get(p.commitment) ?? new Set()).add(p.txHash))
	const receipts = new Map<string, Promise<Receipt>>()
	const receipt = (txHash: string) => {
		const read = receipts.get(txHash) ?? src.receipt(token, txHash, pin)
		receipts.set(txHash, read)
		return read
	}
	const scan: Scan = { src, token, intake, pin, refuse, receipt }
	const valid: Admitted[] = []
	for (const f of distinct(await src.requests(token, pin.number))) {
		if (!requestFieldsValid(f.event)) {
			refuse("request_refused", f.txHash, "invalid_fields")
			continue
		}
		const candidates = paidIn.get(f.event.commitment)
		const admitted = candidates && (await settle(scan, f, candidates))
		if (admitted) valid.push(admitted)
	}
	return once(valid, refuse)
}

/** Exact repeats (one transaction, one event) count once. */
function distinct(found: FoundRequest[]): FoundRequest[] {
	const seen = new Map<string, FoundRequest>()
	for (const f of found) {
		const { label, secret, keyHash, commitment } = f.event
		seen.set(`${f.txHash}:${label}:${secret}:${keyHash}:${commitment}`, f)
	}
	return [...seen.values()]
}

/** The opening `f` and its one payment among `candidates`, or null: refused, or pending while none stands. */
async function settle(s: Scan, f: FoundRequest, candidates: Set<string>): Promise<Admitted | null> {
	const why = await checkOpening(s.token, s.intake, s.pin.number, f.event, await s.receipt(f.txHash))
	if (why) {
		s.refuse("request_refused", f.txHash, why)
		return null
	}
	const payments: Admitted["payment"][] = []
	for (const txHash of candidates) {
		const v = await checkPayment(s.token, s.pin.number, f.event.commitment, await s.receipt(txHash))
		if (v.ok) payments.push(...v.logs.map((log) => ({ ...log, txHash })))
		// A payment above the pin may yet stand, as of a later pin.
		else if (v.reason !== "above_pin") s.refuse("payment_refused", txHash, v.reason)
	}
	if (payments.length > 1) s.refuse("request_refused", f.txHash, "double_paid")
	const [payment] = payments
	if (payments.length !== 1 || !payment) return null
	const { label, commitment } = f.event
	return { leaf: aspLeaf(label), label, commitment, opening: f.txHash, payment }
}

/** Refuses every label and every commitment that more than one standing request names. */
function once(valid: Admitted[], refuse: Refuse): Admitted[] {
	const tally = (keys: bigint[]) => {
		const n = new Map<bigint, number>()
		for (const k of keys) n.set(k, (n.get(k) ?? 0) + 1)
		return n
	}
	const labels = tally(valid.map((v) => v.label))
	const commitments = tally(valid.map((v) => v.commitment))
	return valid.filter((v) => {
		const single = labels.get(v.label) === 1 && commitments.get(v.commitment) === 1
		if (!single) refuse("request_refused", v.opening, "duplicate")
		return single
	})
}
