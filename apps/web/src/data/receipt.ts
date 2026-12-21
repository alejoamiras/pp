import type { BridgeReceipt, BridgeRecordView } from "./stack-types"

/** What names one claimable message: its transaction, and the Inbox message key, which commits to its leaf. */
export type ReceiptId = Pick<BridgeReceipt, "l1TxHash" | "messageKey">

/** One key per claimable message: a reorganisation can include the same transaction again at another leaf. */
export const receiptKey = (r: ReceiptId): string => `${r.l1TxHash.toLowerCase()} ${r.messageKey.toLowerCase()}`

/**
 * Whether a read stands for the receipt `shown`: the same message, or any read when nothing was shown, since a
 * follow or claim of a row shown without a receipt reads the journal's then.
 */
export const shows = (shown: ReceiptId | undefined, read: ReceiptId | undefined): boolean =>
	shown === undefined || (read !== undefined && receiptKey(shown) === receiptKey(read))

type Shown = Pick<BridgeRecordView, "id" | "receipt">

/** Whether a screen's record is the listed `row`: the same record, and the row's receipt if it shows one. */
export const sameRecord = (screen: Shown | null | undefined, row: Shown): boolean =>
	screen !== null && screen !== undefined && screen.id === row.id && shows(row.receipt, screen.receipt)
