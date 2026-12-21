import { useEffect, useId, useState } from "react"
import { useApp, usePageMessage } from "../../app/context"
import { useLabelCheck } from "../../app/queries"
import { offersExits, offersLabelSpends, offersRagequit } from "../../data/capabilities"
import { pendingDelta } from "../../data/pending"
import type { LabelView } from "../../data/labels"
import type { AllowListView, LabelBalance } from "../../data/ports"
import { ActionButton, Bone, LabelChip, SkeletonRow, StateBadge } from "../../ui"
import { labelStateOf } from "./label-state"
import { busyReasonId, PendingAmount } from "./Pending"
import { useActionReason } from "./reasons"

/** `send-label`: a send from this label alone, a developer action beside the panel's Send. */
export type LabelAction = "send-label" | "unshield" | "exit" | "ragequit"

const PUBLIC_EXIT = "Ragequit is public: it shows the label on Ethereum."

/** A row's help: why its spends wait, then what each exit shows, only where the page offers that exit. */
function rowHelp(view: LabelView | null, offers: { exits: boolean; ragequit: boolean }): string {
	const lines = [
		view && !view.can.send ? view.meaning : "",
		offers.ragequit ? PUBLIC_EXIT : "",
		offers.exits && view?.can.unshield ? "Withdraw to Ethereum does not show the label." : "",
	]
	return lines.filter((l) => l !== "").join(" ")
}

interface Props {
	balance: LabelBalance
	allow: AllowListView | undefined
	onAction(kind: LabelAction, balance: LabelBalance): void
	onCheckAgain(): void
}

/** Opens once the failed list's backoff has passed, on the page's timer. */
function CheckAgain({ waitMs, onClick }: { waitMs: number; onClick(): void }) {
	const { source } = useApp()
	const [ready, setReady] = useState(waitMs === 0)
	useEffect(() => {
		setReady(waitMs === 0)
		if (waitMs === 0) return
		const stop = new AbortController()
		void source.timer.sleep(waitMs, stop.signal).then((elapsed) => elapsed && setReady(true))
		return () => stop.abort()
	}, [source, waitMs])
	return (
		<ActionButton disabledReason={ready ? undefined : "Wait a moment before checking again"} onClick={onClick}>
			Check again
		</ActionButton>
	)
}

function useLabelState(allow: AllowListView | undefined, balance: LabelBalance) {
	const { source } = useApp()
	return labelStateOf(useLabelCheck(source, allow, balance.label), offersLabelSpends(source.deployment))
}

/** One label's private balance, its allow-list state in words, and what it can do. */
export function LabelRow({ balance, allow, onAction, onCheckAgain }: Props) {
	const { refusal, tx, aztecAccount, source } = useApp()
	const reasonOf = useActionReason()
	const say = usePageMessage()
	const sharedId = useId()
	const { state, failure, view } = useLabelState(allow, balance)
	const send = reasonOf("transferPrivate", view)
	const unshield = reasonOf("unshield", view)
	// The withdrawal reads the label's notes for its cap.
	const notes = refusal("notes")
	const exit = (notes === null ? undefined : say(notes)) ?? reasonOf("exitPrivate", view)
	const ragequit = reasonOf("ragequit")
	const shared = send !== undefined && send === unshield && busyReasonId(send) === undefined
	const sharedWith = (reason: string | undefined) => busyReasonId(reason) ?? (shared && reason === send ? sharedId : undefined)
	const delta = pendingDelta(tx.activity, aztecAccount, balance)
	const help = rowHelp(view, { exits: offersExits(source.deployment), ragequit: offersRagequit(source.deployment) })
	return (
		<li
			data-testid="label-row"
			data-label={balance.label.toString()}
			data-state={state ?? failure?.code ?? "reading"}
			className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5"
		>
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<LabelChip label={balance.label} />
				<PendingAmount value={balance.balance} delta={delta} />
			</div>
			<div className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
				{view ? (
					<StateBadge tone={view.tone}>{view.text}</StateBadge>
				) : (
					<StateBadge tone="neutral">Reading the allow list</StateBadge>
				)}
			</div>
			<div className="flex flex-wrap items-start gap-1.5">
				<ActionButton disabledReason={send} sharedReasonId={sharedWith(send)} onClick={() => onAction("send-label", balance)}>
					Send from this label
				</ActionButton>
				<ActionButton disabledReason={unshield} sharedReasonId={sharedWith(unshield)} onClick={() => onAction("unshield", balance)}>
					Unshield
				</ActionButton>
				<ActionButton disabledReason={exit} sharedReasonId={sharedWith(exit)} onClick={() => onAction("exit", balance)}>
					Withdraw to Ethereum
				</ActionButton>
				<ActionButton
					tag="public"
					disabledReason={ragequit}
					sharedReasonId={busyReasonId(ragequit)}
					onClick={() => onAction("ragequit", balance)}
				>
					Leave to Ethereum (ragequit)
				</ActionButton>
				{view?.checkAgain ? <CheckAgain waitMs={failure?.retryInMs ?? 0} onClick={onCheckAgain} /> : null}
			</div>
			{shared ? (
				<p id={sharedId} className="text-xs text-ink-3">
					{send}
				</p>
			) : null}
			{help === "" ? null : <p className="text-xs text-ink-3">{help}</p>}
		</li>
	)
}

/** A label row still being read: its four actions at their widths, wrapping as the real ones do, and two lines of help. */
export function LabelRowSkeleton() {
	return (
		<SkeletonRow>
			<div className="flex flex-wrap items-start gap-1.5">
				<Bone box className="h-8 w-28" />
				<Bone box className="h-8 w-20" />
				<Bone box className="h-8 w-40" />
				<Bone box className="h-8 w-56" />
			</div>
			<div className="grid gap-2">
				<Bone className="h-3 w-full" />
				<Bone className="h-3 w-1/3" />
			</div>
		</SkeletonRow>
	)
}
