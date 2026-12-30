import { useApp, useSignerVerdict } from "../../app/context"
import type { AztecAction } from "../../data/capabilities"
import { exitNeedsSpendWallet, grantNeeds, pageOffers, sendNeedsSpendWallet } from "../../data/capabilities"
import { codeOf, pageMessageOf } from "../../data/errors"
import { type LabelView, labelOpen } from "../../data/labels"
import type { TxAction } from "../../data/tx"
import { signerReason } from "../bridge/SignerStop"

/**
 * What to do when the Aztec wallet does not answer a read: a locked wallet refuses every call, and one still syncing a
 * large account can give up on a first read and answer later, so the page's own poll is the way back.
 */
export const WALLET_READ_FAILED =
	"Check that your Aztec wallet is open and unlocked. The page reads again by itself and shows them once your wallet answers, or try again now."

/** A token read the deployment refused: the bridge on chain is not the one this build was made for, which no read changes. */
export const DEPLOYMENT_READ_MISMATCH =
	"The bridge on chain does not match this page's deployment, so this page cannot read from it, and reading again will not change that. Reload the page; if this stays, this page is not the bridge's own."

/** Whether a token read failed because the deployment refused it, which the page reads no more on its own. */
export const deploymentRefused = (error: unknown): boolean => codeOf(error) === "DEPLOYMENT_MISMATCH"

/**
 * Why an Aztec action is closed, first reason first: for the ragequit and Send, which go through the enclave signer
 * where the page has one, the page's verdict on it; then the grant or stage, a send already in flight, one from this account that
 * may still land, or the finality wait, then the label's state. `undefined` when it is open. `label` is `null` while
 * the allow list is still being read, which closes the checked spends only.
 */
export function useActionReason() {
	const { refusal, tx, aztecAccount, source } = useApp()
	const page = pageOffers(source.deployment)
	const signer = signerReason(useSignerVerdict().verdict)
	return (action: AztecAction & TxAction, label?: LabelView | null): string | undefined => {
		if (THROUGH_SIGNER.has(action) && signer !== undefined) return signer
		const code = refusal(action) ?? tx.blocked(action, aztecAccount)
		if (code !== null) return pageMessageOf(code, page)
		if (label === undefined || !isLabelSpend(action)) return undefined
		if (label === null) return "Reading the allow list…"
		return labelOpen(action, label) ? undefined : label.reason
	}
}

/**
 * The actions the enclave signer co-signs where the page has one: no verdict but a clear one lets them open, in the
 * panel's buttons and in their dialogs alike.
 */
export const THROUGH_SIGNER: ReadonlySet<TxAction> = new Set(["ragequit", "transferPrivate", "exitPrivate"])

const isLabelSpend = (a: TxAction): a is Parameters<typeof labelOpen>[0] =>
	a === "transferPrivate" || a === "unshield" || a === "exitPrivate"

/**
 * Why the account's one-amount Unshield or Withdraw to Ethereum is closed: where the wallet seals the withdrawal, the
 * page's verdict on the enclave signer first; then the build's refusal or the grant of each call it may dispatch (the
 * one-label call and the pair), a send in flight or one from this account that may still land, then the notes read its
 * plan rests on. Each label's own state is the plan's to weigh. `undefined` when it is open.
 */
export function useLabelsReason() {
	const { refusal, tx, aztecAccount, source } = useApp()
	const page = pageOffers(source.deployment)
	const sealed = exitNeedsSpendWallet(source.deployment)
	const signer = signerReason(useSignerVerdict().verdict)
	return (action: "unshield" | "exitPrivate"): string | undefined => {
		if (action === "exitPrivate" && sealed && signer !== undefined) return signer
		const pair = action === "exitPrivate" ? "exitPrivatePair" : "unshieldPair"
		const code = refusal(action) ?? refusal(pair) ?? tx.blocked(action, aztecAccount) ?? refusal("notes")
		return code === null ? undefined : pageMessageOf(code, page)
	}
}

/** Why Request a payment is closed: the opening's grant, then the read of its code, then a send in flight or held. */
export function useRequestReason() {
	const { refusal, tx, aztecAccount, source } = useApp()
	const page = pageOffers(source.deployment)
	return (): string | undefined => {
		const refused =
			grantNeeds("openRequest")
				.map((a) => refusal(a))
				.find((r) => r !== null) ?? null
		const code = refused ?? tx.blocked("openRequest", aztecAccount)
		return code === null ? undefined : pageMessageOf(code, page)
	}
}

/**
 * Why the account's Send is closed: where the wallet seals each transaction, the page's verdict on the enclave signer
 * first; then the build's refusal or the grant of each action it may dispatch, `transferBatch` (`transferLabels`, with
 * `transferPair` and `notes` where nothing seals it) and `transferPrivate` for one label; then a send in flight or one
 * from this account that may still land. `undefined` when it is open.
 */
export function useSendReason() {
	const { refusal, tx, aztecAccount, source } = useApp()
	const page = pageOffers(source.deployment)
	const sealed = sendNeedsSpendWallet(source.deployment)
	const signer = signerReason(useSignerVerdict().verdict)
	return (): string | undefined => {
		if (sealed && signer !== undefined) return signer
		const code =
			refusal("transferLabels") ?? refusal("transferPrivate") ?? tx.blocked("transferPrivate", aztecAccount) ?? refusal("notes")
		return code === null ? undefined : pageMessageOf(code, page)
	}
}
