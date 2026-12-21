import type { BridgeReceipt, BridgeRecordView } from "./stack-types"

/** What names one claimable message: its transaction, and the Inbox message key, which commits to its leaf. */
export type ReceiptId = Pick<BridgeReceipt, "l1TxHash" | "messageKey">

/** One key per receipt read: a reorganisation can include the same transaction again at another leaf. */
export const receiptKey = (r: ReceiptId): string => `${r.l1TxHash.toLowerCase()} ${r.messageKey.toLowerCase()}`

/**
 * One key per claim: the Inbox message key alone. It commits to the bridge's content, its secret hash and its leaf,
 * never to the Ethereum transaction, so a replacement a reorganisation includes at the same leaf carries the same
 * message, and one claim consumes it under either transaction.
 */
export const claimId = (r: Pick<ReceiptId, "messageKey">): string => r.messageKey.toLowerCase()

/** Whether a read's claim is the claim of the message `shown`: the same message, or any read when nothing was shown. */
export const sameClaim = (shown: ReceiptId | undefined, read: ReceiptId | undefined): boolean =>
	shown === undefined || (read !== undefined && claimId(shown) === claimId(read))

/** One claim transaction's identity: its recipient and its claims' messages, in order. */
export const claimKey = (recipient: string, receipts: readonly Pick<ReceiptId, "messageKey">[]): string =>
	[recipient.toLowerCase(), ...receipts.map(claimId)].join(" ")

/**
 * Whether a read stands for the receipt `shown`: the same message, or any read when nothing was shown, since a
 * follow or claim of a row shown without a receipt reads the journal's then.
 */
export const shows = (shown: ReceiptId | undefined, read: ReceiptId | undefined): boolean =>
	shown === undefined || (read !== undefined && receiptKey(shown) === receiptKey(read))

/** A record as a screen shows it: its id, and its receipt once verified. */
export type Shown = Pick<BridgeRecordView, "id" | "receipt">

/** One bridge under one receipt: a record's id and the receipt it shows, or none. Only `bridgeKey` makes one. */
export type BridgeKey = string & { readonly __brand: "BridgeKey" }

export const bridgeKey = (r: { readonly id: string; readonly receipt?: ReceiptId | undefined }): BridgeKey =>
	`${r.id} ${r.receipt ? receiptKey(r.receipt) : ""}` as BridgeKey

/**
 * Per-claim state, put and read by record, by its claim (`claimId`). An entry put under a receipt answers for every
 * receipt of that message; one put under none answers for every receipt of its id, and a record shown under none is
 * answered by any entry of its id: a message unknown at either end may be the one, so it holds rather than frees.
 */
export interface ClaimMap<V> {
	has(r: Shown): boolean
	/** The entry answering for `r`; `undefined` when none does. */
	get(r: Shown): V | undefined
	set(r: Shown, value: V): void
	/** Removes the entry put under `r`'s own message, or under none when `r` shows none. */
	delete(r: Shown): void
	readonly size: number
}

export function claimMap<V>(): ClaimMap<V> {
	const byId = new Map<string, Map<string, V>>()
	const exact = (r: Shown) => (r.receipt ? claimId(r.receipt) : "")
	const found = (r: Shown): [V] | null => {
		const under = byId.get(r.id)
		if (!under || under.size === 0) return null
		if (!r.receipt) return [under.values().next().value as V]
		for (const k of [exact(r), ""]) if (under.has(k)) return [under.get(k) as V]
		return null
	}
	return {
		has: (r) => found(r) !== null,
		get: (r) => found(r)?.[0],
		set(r, value) {
			const under = byId.get(r.id) ?? new Map<string, V>()
			byId.set(r.id, under.set(exact(r), value))
		},
		delete(r) {
			const under = byId.get(r.id)
			under?.delete(exact(r))
			if (under?.size === 0) byId.delete(r.id)
		},
		get size() {
			let n = 0
			for (const under of byId.values()) n += under.size
			return n
		},
	}
}

/** A record as a read returns it, for `readsUnclaimed`. */
type Read = Pick<BridgeRecordView, "id" | "step" | "receipt" | "recipient" | "amount">

/** A read of the bridge `k`: under its id and receipt, to its recipient at its amount. With no receipt shown, the
 * recipient and amount alone tell it from another attempt's record under its id. */
const readOf = (k: Omit<Read, "step">) => (v: Read) =>
	v.id === k.id && v.recipient === k.recipient && v.amount === k.amount && shows(k.receipt, v.receipt)

/** Whether `views`, the journal's or `recover`'s reads (each with its own stage), show the bridge `k` claimable. */
export const readsClaimable = (views: readonly Read[], k: Omit<Read, "step">): boolean =>
	views.some((v) => v.step === "claimable" && readOf(k)(v))

/**
 * Whether reads show the bridge `k` unclaimed now, as a claim of it requires: claimable in the journal `views`, or
 * among `recover`'s unclaimed bridges `listed`. A record read claimed is the caller's to weigh.
 */
export function readsUnclaimed(views: readonly Read[], listed: readonly Read[], k: Omit<Read, "step">): boolean {
	return readsClaimable(views, k) || listed.some(readOf(k))
}

/** Whether a screen's record is the listed `row`: the same record, and the row's receipt if it shows one. */
export const sameRecord = (screen: Shown | null | undefined, row: Shown): boolean =>
	screen !== null && screen !== undefined && screen.id === row.id && shows(row.receipt, screen.receipt)
