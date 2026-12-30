import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { type AnswersAt, rereadFrom, useAnsweredSince } from "../../app/answers"
import { useApp, usePageOffers } from "../../app/context"
import { failureMessageOf } from "../../data/errors"
import { balancesKey, useBalances } from "../../app/queries"
import { LIST_WAIT_COPY, STAGE_COPY } from "../../data/pending"
import type { SendLimits, SendPlan, sendMax } from "../../data/send-plan"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton, Bone, Callout, type Fact, Facts, LabelChip, Loading, plainAmount, Stepper, shortHex } from "../../ui"
import { ShowMore } from "../balances/ShowMore"
import type { LeftOut, SendFunds } from "./send-funds"

type SendRoom = ReturnType<typeof sendMax<LeftOut>>
import { type SeriesEnd, type SeriesStep, type StepResult, sendMinutes } from "./series"
import { COUNT_SEEN, FailedCallout, FIRST_SEND, LINKED_LABELS, RevertLine, SpendWindowNote, UNREAD } from "./shared"
import type { SeriesState } from "./useSendSeries"

function useUnits() {
	const { source } = useApp()
	const { decimals, symbol } = source.deployment
	return (amount: bigint) => `${plainAmount(amount, decimals)} ${symbol}`
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

export function Parts({ sends }: { sends: SeriesStep["sends"] }) {
	const units = useUnits()
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
			{sends.map((s) => (
				<span key={s.label.toString()} className="flex items-center gap-1.5 text-meta">
					<LabelChip label={s.label} />
					{units(s.amount)}
				</span>
			))}
		</div>
	)
}

/** While a spend across labels waits for every label's reads. */
export function FundsSkeleton({ status, paused }: { status: string; paused: boolean }) {
	return (
		<Loading status={status} paused={paused}>
			<li className="grid gap-2">
				<Bone className="h-3 w-24" />
				<Bone box className="h-9 w-full" />
				<Bone className="h-3 w-40" />
			</li>
		</Loading>
	)
}

export function ReadFailed({ status, account }: { status: string; account: AztecAddress }) {
	const client = useQueryClient()
	return (
		<Callout tone="bad" title="We could not read your labels" role="alert">
			<p>{status}</p>
			<div className="mt-2">
				<ActionButton onClick={() => void client.refetchQueries({ queryKey: ["aztec", account] })}>Try again</ActionButton>
			</div>
		</Callout>
	)
}

/** How a spend across labels names itself: "send" or "withdrawal", and its verb, "send" or "withdraw". */
export type SpendWords = { noun: string; verb: string }

interface RoomProps {
	funds: Extract<SendFunds, { ready: true }>
	room: SendRoom
	limits: SendLimits
	words?: SpendWords
}

const SEND_WORDS: SpendWords = { noun: "send", verb: "send" }

/**
 * Why the most this spend can pay is below the private total: labels past those read, with Show more, labels that
 * cannot pay now, notes past a label's 8 largest, and the transactions one spend may take when they leave a label out.
 */
export function RoomNote({ account, ...p }: RoomProps & { account: AztecAddress }) {
	return (
		<>
			{p.funds.cut ? (
				<Callout tone="attn" title="Not every label is listed">
					<p>
						This account holds more labels than this page has read, so only the labels read so far pay in this{" "}
						{(p.words ?? SEND_WORDS).noun}.
					</p>
					<ShowMore list="balances" account={account} />
				</Callout>
			) : null}
			<Room {...p} />
		</>
	)
}

function Room({ funds, room, limits, words = SEND_WORDS }: RoomProps) {
	const units = useUnits()
	return (
		<div className="grid gap-1.5 text-xs text-ink-3" data-testid="send-room">
			{room.capped ? (
				<p>
					Up to {units(room.max)} in one {words.noun} ({plural(limits.maxTxs, "approval")}); {words.verb} again for the rest.
				</p>
			) : null}
			{funds.short ? <p>A label pays at most its 8 largest notes in one {words.noun}.</p> : null}
			{room.skipped.length > 0 ? (
				<div className="grid gap-1">
					<p>Left out now:</p>
					<ul className="grid gap-1">
						{room.skipped.map((f) => (
							<li key={f.label.toString()} data-testid="left-out" className="flex flex-wrap items-center gap-2">
								<LabelChip label={f.label} />
								<span>
									{units(f.reason.balance)}: {f.reason.text}
								</span>
							</li>
						))}
					</ul>
				</div>
			) : null}
		</div>
	)
}

/** Before the confirm: approvals and time first, then which labels pay, then what the recipient learns and, where the wallet seals, the window. */
export function SendPreview({ plan, from, recipient }: { plan: SendPlan<LeftOut>; from: AztecAddress; recipient: AztecAddress | null }) {
	const { tx } = useApp()
	return (
		<>
			<section data-testid="send-preview" className="grid gap-2 rounded-control bg-glass-2 px-3 py-2.5">
				<p className="text-ui font-semibold">
					{plural(plan.txs.length, "approval")} in your wallet, about {sendMinutes(plan.txs.map((sends) => ({ sends })))} min
				</p>
				<ol className="grid gap-2">
					{plan.txs.map((sends, i) => (
						<li key={sends[0]?.label.toString() ?? i} data-testid="send-preview-tx" className="grid gap-1">
							{plan.txs.length > 1 ? <span className="text-cap font-semibold text-ink-3">Transaction {i + 1}</span> : null}
							<Parts sends={sends} />
						</li>
					))}
				</ol>
				<p className="text-xs text-ink-3">{COUNT_SEEN}</p>
				{plan.txs.some((sends) => sends.length > 1) ? <p className="text-xs text-ink-3">{LINKED_LABELS}</p> : null}
				<SpendWindowNote />
			</section>
			{recipient && tx.isNewRecipient(from, recipient) ? (
				<Callout tone="attn" title="First send to this recipient">
					{FIRST_SEND}
				</Callout>
			) : null}
		</>
	)
}

function Elapsed({ since }: { since: number }) {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), 1_000)
		return () => clearInterval(id)
	}, [])
	const s = Math.max(0, Math.floor((now - since) / 1_000))
	return (
		<span className="font-mono">
			{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}
		</span>
	)
}

const hashOf = (r: StepResult | undefined) => (r && r.kind !== "stopped" && r.txHash ? shortHex(r.txHash) : undefined)

/** While a send is out: what it carries, one segment per transaction, and the current one's stage. */
export function SendProgress({ state, onStop }: { state: Extract<SeriesState, { kind: "sending" }>; onStop(): void }) {
	const { series, results, stage, since, waiting } = state
	const n = series.steps.length
	const at = results.length
	const copy = waiting ? LIST_WAIT_COPY : STAGE_COPY[stage]
	const after =
		at < n - 1 ? " Closing this window does not stop this one, but sends none after it." : " Closing this window does not stop it."
	return (
		<>
			<Facts facts={series.summary} />
			{n > 1 ? (
				<Stepper
					label="Transactions"
					steps={series.steps.map((_, k) => ({
						key: String(k),
						name: `Transaction ${k + 1} of ${n}`,
						status: k < at ? "done" : k === at ? "current" : "todo",
						...(k < at && hashOf(results[k]) ? { meta: hashOf(results[k]) } : {}),
					}))}
				/>
			) : null}
			<Callout tone="wait" busy role="status" title={n > 1 ? `${at + 1} of ${n}: ${copy.title}` : copy.title}>
				{copy.body}
				{stage === "preparing" ? null : after}
				<span className="mt-1 block text-meta">
					Keep this page open · <Elapsed since={since} />
				</span>
			</Callout>
			{stage === "preparing" ? (
				<div>
					<ActionButton onClick={onStop}>Stop</ActionButton>
				</div>
			) : null}
		</>
	)
}

function Landed({ steps, results }: { steps: readonly SeriesStep[]; results: readonly StepResult[] }) {
	const units = useUnits()
	const landed = steps.filter((_, k) => results[k]?.kind === "landed")
	if (landed.length === 0) return null
	return (
		<ol className="grid gap-2">
			{landed.map((s, k) => (
				<li key={hashOf(results[k]) ?? k} data-testid="sent-tx" className="grid gap-1 rounded-control bg-glass-2 px-3 py-2">
					<span className="flex flex-wrap justify-between gap-2 text-meta font-semibold">
						{units(s.amount)}
						<span className="font-mono font-normal text-ink-3">{hashOf(results[k]) ?? ""}</span>
					</span>
					<Parts sends={s.sends} />
				</li>
			))}
		</ol>
	)
}

/** After a paused send, the rest is offered once the account's reads asked for by Refresh have landed. */
function PausedRest({ account, rest, verb, onRest }: { account: AztecAddress; rest: bigint; verb: string; onRest(rest: bigint): void }) {
	const client = useQueryClient()
	const { aztec, refusal } = useApp()
	const balances = useBalances(aztec, account, refusal("balances") === null)
	const units = useUnits()
	const [at, setAt] = useState<AnswersAt | null>(null)
	const [since] = useAnsweredSince(at, [balancesKey(account)])
	// Only a balance read started after the click counts.
	const read = balances.isSuccess && since?.data === true
	const refresh = () => setAt(rereadFrom(client, [balancesKey(account)]))
	return (
		<div className="flex flex-wrap items-start gap-2">
			<ActionButton onClick={refresh}>Refresh</ActionButton>
			<ActionButton
				variant="primary"
				disabledReason={read ? undefined : "Refresh first, so the next transaction sees the last one."}
				onClick={() => onRest(rest)}
			>
				{verb} the remaining {units(rest)}
			</ActionButton>
		</div>
	)
}

type Ended = Exclude<SeriesEnd, { kind: "failed" }>

/** What an ended series says: its success, and the verb that offers the rest. */
export interface EndCopy {
	done: string
	verb: string
}

const SEND_END: EndCopy = { done: "The transfer is on Aztec. The recipient sees each part under its own label.", verb: "Send" }

/** What went out and why the rest did not, in the page's words. */
function EndCallout({ end, steps, copy }: { end: Ended; steps: readonly SeriesStep[]; copy: EndCopy }) {
	const page = usePageOffers()
	const n = steps.length
	const total = steps.reduce((sum, s) => sum + s.amount, 0n)
	const units = useUnits()
	if (end.kind === "done")
		return (
			<Callout tone="ok" title="Sent" role="status">
				{end.read ? copy.done : UNREAD}
			</Callout>
		)
	const out = `${units(end.sent)} of ${units(total)} went out in ${end.landed} of ${n} transactions.`
	if (end.kind === "held")
		return (
			<>
				<FailedCallout
					{...end.failure}
					prefix={`${n > 1 ? `Transaction ${end.landed + 1} of ${n}, ` : ""}${units(steps[end.landed]?.amount ?? 0n)}: `}
				/>
				{end.landed > 0 ? <p className="text-meta text-ink-2">{out}</p> : null}
			</>
		)
	if (end.kind === "paused")
		return (
			<Callout tone="wait" title="Paused" role="status">
				{out} The last one is in an Aztec block, but your balances were not read in time, so the rest was not sent. Refresh them,
				then {copy.verb.toLowerCase()} the remaining {units(end.rest)}.
			</Callout>
		)
	return (
		<Callout tone="attn" title="Partly sent" role="alert">
			<p>{out} The rest was not sent.</p>
			{end.failure ? (
				<p>{`Transaction ${end.landed + 1}: ${failureMessageOf(end.failure.code, page, end.failure.facts)}`}</p>
			) : end.stopped ? (
				<p>You stopped it before it was submitted.</p>
			) : null}
			{end.failure?.txHash ? <p className="font-mono text-meta">Transaction {shortHex(end.failure.txHash)}</p> : null}
			<RevertLine reason={end.failure?.reason} />
		</Callout>
	)
}

interface EndProps {
	end: Ended
	/** What the series showed while out: its recipient or payee is named again here. */
	summary: readonly Fact[]
	account: AztecAddress
	steps: readonly SeriesStep[]
	results: readonly StepResult[]
	onRest(rest: bigint): void
	copy?: EndCopy
}

/** The facts that say where a series' money went: every one of its transactions goes there. */
const WHERE: ReadonlySet<string> = new Set(["to", "payee"])

/**
 * How a series ended once anything of it landed or may have: what went out, to whom, and what may still be
 * sent. Only the recipient or payee of `summary` is shown again: its amount is the series', not what went out.
 */
export function SendEnd({ end, summary, account, steps, results, onRest, copy = SEND_END }: EndProps) {
	const units = useUnits()
	return (
		<>
			<EndCallout end={end} steps={steps} copy={copy} />
			<Facts facts={summary.filter((f) => WHERE.has(f.key))} />
			<Landed steps={steps} results={results} />
			{end.kind === "partial" ? (
				<div>
					<ActionButton variant="primary" onClick={() => onRest(end.rest)}>
						{copy.verb} the remaining {units(end.rest)}
					</ActionButton>
				</div>
			) : null}
			{end.kind === "paused" ? <PausedRest account={account} rest={end.rest} verb={copy.verb} onRest={onRest} /> : null}
		</>
	)
}
