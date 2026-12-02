import { useApp } from "../../app/context"
import type { AztecAction } from "../../data/capabilities"
import { messageOf } from "../../data/errors"
import type { LabelView } from "../../data/labels"
import type { TxAction } from "../../data/tx"

/**
 * Why an Aztec action is closed, first reason first: the grant or stage, a send already in flight, one
 * from this account that may still land, or the finality wait, then the label's state. `undefined`
 * when it is open. `label` is `null` while the allow list is still being read, which closes the
 * checked spends only.
 */
export function useActionReason() {
	const { refusal, tx, aztecAccount } = useApp()
	return (action: AztecAction & TxAction, label?: LabelView | null): string | undefined => {
		const code = refusal(action) ?? tx.blocked(action, aztecAccount)
		if (code !== null) return messageOf(code)
		if (label === undefined || action === "ragequit") return undefined
		if (label === null) return "Reading the allow list…"
		const open = action === "transferPrivate" ? label.can.send : label.can.unshield
		return open ? undefined : label.reason
	}
}

/** Why Request a payment is closed: the opening's grant, then the read of its code, then a send in flight or held. */
export function useRequestReason() {
	const { refusal, tx, aztecAccount } = useApp()
	return (): string | undefined => {
		const code = refusal("openRequest") ?? refusal("requestCodes") ?? tx.blocked("openRequest", aztecAccount)
		return code === null ? undefined : messageOf(code)
	}
}

/**
 * Why the account's Send is closed: the grant of what it dispatches (`transferBatch` needs `transferLabels` and
 * `notes`; `transferPrivate`, for a one-label transaction, comes with them, since a grant keeps the token's scopes
 * only all together), then a send in flight or one from this account that may still land. `undefined` when it is open.
 */
export function useSendReason() {
	const { refusal, tx, aztecAccount } = useApp()
	return (): string | undefined => {
		const code = refusal("transferLabels") ?? tx.blocked("transferPrivate", aztecAccount) ?? refusal("notes")
		return code === null ? undefined : messageOf(code)
	}
}
