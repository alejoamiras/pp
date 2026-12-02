/**
 * The full scan the reader replaced, kept as the oracle its property test compares against: the same rules,
 * every event and receipt read again at each pin. Shields read their receipt against the pin, with debits from
 * its effect, as the reader does. Change it only when the rules themselves change.
 */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf } from "@pp/bridge-spec"
import { checkBirth, checkOpening, checkPayment, type PaidLog, type Receipt, type RequestPaid, requestFieldsValid } from "../check"
import type { BirthPin, FoundBirth, FoundRequest } from "../source"

/** A fault-free view of one chain as of a pin. */
export interface ReferenceSource {
	announcements(token: AztecAddress, toBlock: number): Promise<FoundBirth[]>
	requests(token: AztecAddress, toBlock: number): Promise<FoundRequest[]>
	/** Every `RequestPaid` event of `token` in blocks `[1, toBlock]`. */
	payments(token: AztecAddress, toBlock: number): Promise<RequestPaid[]>
	receipt(token: AztecAddress, txHash: string, pin: BirthPin): Promise<Receipt>
}

type Admitted = { leaf: bigint; label: bigint; commitment: bigint; opening: string; payment: PaidLog & { txHash: string } }

/** Approved leaves as of `pin`, unique. */
export async function referenceLeaves(
	src: ReferenceSource,
	tokens: readonly AztecAddress[],
	intake: AztecAddress,
	pin: BirthPin,
): Promise<bigint[]> {
	const leaves = new Set<bigint>()
	for (const token of tokens) {
		for (const leaf of await shields(src, token, pin)) leaves.add(leaf)
		for (const r of await scanRequests(src, token, intake, pin)) leaves.add(r.leaf)
	}
	return [...leaves]
}

async function shields(src: ReferenceSource, token: AztecAddress, pin: BirthPin): Promise<bigint[]> {
	const txs = new Map<string, Promise<Receipt>>()
	const leaves: bigint[] = []
	for (const f of await src.announcements(token, pin.number)) {
		const tx = txs.get(f.txHash) ?? src.receipt(token, f.txHash, pin)
		txs.set(f.txHash, tx)
		const v = await checkBirth(token, pin.number, f.event, await tx)
		if (v.ok) leaves.push(v.leaf)
	}
	return leaves
}

async function scanRequests(src: ReferenceSource, token: AztecAddress, intake: AztecAddress, pin: BirthPin): Promise<Admitted[]> {
	const paidIn = new Map<bigint, Set<string>>()
	for (const p of await src.payments(token, pin.number)) paidIn.set(p.commitment, (paidIn.get(p.commitment) ?? new Set()).add(p.txHash))
	const receipts = new Map<string, Promise<Receipt>>()
	const receipt = (txHash: string) => {
		const read = receipts.get(txHash) ?? src.receipt(token, txHash, pin)
		receipts.set(txHash, read)
		return read
	}
	const valid: Admitted[] = []
	for (const f of distinct(await src.requests(token, pin.number))) {
		if (!requestFieldsValid(f.event)) continue
		const candidates = paidIn.get(f.event.commitment)
		const admitted = candidates && (await settle(token, intake, pin, receipt, f, candidates))
		if (admitted) valid.push(admitted)
	}
	return once(valid)
}

function distinct(found: FoundRequest[]): FoundRequest[] {
	const seen = new Map<string, FoundRequest>()
	for (const f of found) {
		const { label, secret, keyHash, commitment } = f.event
		seen.set(`${f.txHash}:${label}:${secret}:${keyHash}:${commitment}`, f)
	}
	return [...seen.values()]
}

async function settle(
	token: AztecAddress,
	intake: AztecAddress,
	pin: BirthPin,
	receipt: (txHash: string) => Promise<Receipt>,
	f: FoundRequest,
	candidates: Set<string>,
): Promise<Admitted | null> {
	if (await checkOpening(token, intake, pin.number, f.event, await receipt(f.txHash))) return null
	const payments: Admitted["payment"][] = []
	for (const txHash of candidates) {
		const v = await checkPayment(token, pin.number, f.event.commitment, await receipt(txHash))
		if (v.ok) payments.push(...v.logs.map((log) => ({ ...log, txHash })))
	}
	const [payment] = payments
	if (payments.length !== 1 || !payment) return null
	const { label, commitment } = f.event
	return { leaf: aspLeaf(label), label, commitment, opening: f.txHash, payment }
}

function once(valid: Admitted[]): Admitted[] {
	const tally = (keys: bigint[]) => {
		const n = new Map<bigint, number>()
		for (const k of keys) n.set(k, (n.get(k) ?? 0) + 1)
		return n
	}
	const labels = tally(valid.map((v) => v.label))
	const commitments = tally(valid.map((v) => v.commitment))
	return valid.filter((v) => labels.get(v.label) === 1 && commitments.get(v.commitment) === 1)
}
