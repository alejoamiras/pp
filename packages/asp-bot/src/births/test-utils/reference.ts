/**
 * The full scan the reader replaced, kept as the oracle its property test compares against: the same rules,
 * every event and receipt read again at each pin. Shields read their receipt against the pin, with debits from
 * its effect, as the reader does. Change it only when the rules themselves change.
 */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf } from "@pp/bridge-spec"
import { checkBirth, checkPayment, type PaidLog, type Receipt, type RequestPaid } from "../check"
import type { BirthPin, FoundBirth } from "../source"

/** A fault-free view of one chain as of a pin. */
export interface ReferenceSource {
	announcements(token: AztecAddress, toBlock: number): Promise<FoundBirth[]>
	/** Every `RequestPaid` event of `token` in blocks `[1, toBlock]`. */
	payments(token: AztecAddress, toBlock: number): Promise<RequestPaid[]>
	receipt(token: AztecAddress, txHash: string, pin: BirthPin): Promise<Receipt>
	requestLabel(token: AztecAddress, ephX: bigint): Promise<bigint>
}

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
		for (const leaf of await scanRequests(src, token, intake, pin)) leaves.add(leaf)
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

/** Each commitment's one standing payment under `intake`, refused with every other request whose label it shares. */
async function scanRequests(src: ReferenceSource, token: AztecAddress, intake: AztecAddress, pin: BirthPin): Promise<bigint[]> {
	const paidIn = new Map<bigint, Set<string>>()
	for (const p of await src.payments(token, pin.number)) paidIn.set(p.commitment, (paidIn.get(p.commitment) ?? new Set()).add(p.txHash))
	const labels: bigint[] = []
	for (const [commitment, txs] of paidIn) {
		const paid: PaidLog[] = []
		for (const txHash of txs) {
			const v = await checkPayment(token, intake, pin.number, commitment, await src.receipt(token, txHash, pin))
			if (v.ok) paid.push(...v.logs)
		}
		const [only] = paid
		if (paid.length === 1 && only) labels.push(await src.requestLabel(token, only.ephX))
	}
	const n = new Map<bigint, number>()
	for (const l of labels) n.set(l, (n.get(l) ?? 0) + 1)
	return labels.filter((l) => n.get(l) === 1).map(aspLeaf)
}
