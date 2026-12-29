/**
 * The full scan the reader replaced, kept as the oracle its property test compares against: the same rules,
 * every event and receipt read again at each pin. Shields read their receipt against the pin, with debits from
 * its effect, as the reader does. Change it only when the rules themselves change.
 */
import type { AztecAddress } from "@aztec-labs/aztec.js/addresses"
import { aspLeaf } from "@pp/bridge-spec"
import { checkBirth, checkPayment, type PaidLog, type Receipt, type RequestPaid } from "../check"
import { chainOrder, earlier, type Place } from "../order"
import type { BirthPin, FoundBirth } from "../source"

/** A fault-free view of one chain as of a pin. */
export interface ReferenceSource {
	announcements(token: AztecAddress, toBlock: number): Promise<FoundBirth[]>
	/** Every `RequestPaid` event of `token` in blocks `[1, toBlock]`. */
	payments(token: AztecAddress, toBlock: number): Promise<RequestPaid[]>
	receipt(token: AztecAddress, txHash: string, pin: BirthPin): Promise<Receipt>
	requestLabel(token: AztecAddress, ephX: bigint): Promise<bigint>
}

type Placed = { leaf: bigint; place: Place }

const placeOf = (tx: Receipt): Place => ({ block: tx.block, txIndex: tx.txIndex ?? 0 })

/** Approved leaves as of `pin`, unique; past `cap`, the first `cap` in chain order, each at its earliest place. */
export async function referenceLeaves(
	src: ReferenceSource,
	tokens: readonly AztecAddress[],
	intake: AztecAddress,
	pin: BirthPin,
	cap = Number.POSITIVE_INFINITY,
): Promise<bigint[]> {
	const leaves = new Map<bigint, Place>()
	const add = ({ leaf, place }: Placed) => {
		const seen = leaves.get(leaf)
		if (!seen || earlier(place, seen)) leaves.set(leaf, place)
	}
	for (const token of tokens) {
		for (const p of await shields(src, token, pin)) add(p)
		for (const p of await scanRequests(src, token, intake, pin)) add(p)
	}
	const order = [...leaves].map(([leaf, place]) => ({ leaf, ...place })).sort(chainOrder)
	return order.slice(0, cap).map((b) => b.leaf)
}

async function shields(src: ReferenceSource, token: AztecAddress, pin: BirthPin): Promise<Placed[]> {
	const txs = new Map<string, Promise<Receipt>>()
	const leaves: Placed[] = []
	for (const f of await src.announcements(token, pin.number)) {
		const tx = txs.get(f.txHash) ?? src.receipt(token, f.txHash, pin)
		txs.set(f.txHash, tx)
		const v = await checkBirth(token, pin.number, f.event, await tx)
		if (v.ok) leaves.push({ leaf: v.leaf, place: placeOf(await tx) })
	}
	return leaves
}

/** Each commitment's one standing payment under `intake`, refused with every other request whose label it shares. */
async function scanRequests(src: ReferenceSource, token: AztecAddress, intake: AztecAddress, pin: BirthPin): Promise<Placed[]> {
	const paidIn = new Map<bigint, Set<string>>()
	for (const p of await src.payments(token, pin.number)) paidIn.set(p.commitment, (paidIn.get(p.commitment) ?? new Set()).add(p.txHash))
	const labels: { label: bigint; place: Place }[] = []
	for (const [commitment, txs] of paidIn) {
		const paid: { log: PaidLog; place: Place }[] = []
		for (const txHash of txs) {
			const tx = await src.receipt(token, txHash, pin)
			const v = await checkPayment(token, intake, pin.number, commitment, tx)
			if (v.ok) paid.push(...v.logs.map((log) => ({ log, place: placeOf(tx) })))
		}
		const [only] = paid
		if (paid.length === 1 && only) labels.push({ label: await src.requestLabel(token, only.log.ephX), place: only.place })
	}
	const n = new Map<bigint, number>()
	for (const { label } of labels) n.set(label, (n.get(label) ?? 0) + 1)
	return labels.filter(({ label }) => n.get(label) === 1).map(({ label, place }) => ({ leaf: aspLeaf(label), place }))
}
