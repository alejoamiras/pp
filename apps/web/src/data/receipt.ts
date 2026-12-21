import type { BridgeReceipt } from "./stack-types"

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
