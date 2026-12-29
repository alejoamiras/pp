import { useApp } from "../../app/context"
import { useRequestCodes, useRequestStatus } from "../../app/queries"
import { pageOffers } from "../../data/capabilities"
import { codeOf, pageMessageOf } from "../../data/errors"
import { formatRequestCode, type OpenedRequest } from "../../data/request-code"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton, Amount, Callout, CopyButton, EmptyState, Loading, labelHex, SkeletonRow, StateBadge, shortHex } from "../../ui"
import { pinFailure, WALLET_READ_FAILED } from "./reasons"

const NOT_GRANTED =
	"Your Aztec wallet did not allow this page to read the token's private events, which carry your request codes. Disconnect, connect again, and allow the whole request."

/** Its status from the token's payments, never from balance rows, which vanish once the note is spent. */
function RequestRow({ request }: { request: OpenedRequest }) {
	const { source } = useApp()
	const status = useRequestStatus(source, request.commitment)
	// A failed poll wins over the last answer, which TanStack keeps until a later poll succeeds.
	const answer = status.isError ? undefined : status.data
	const state = status.isError ? "unknown" : (answer?.status ?? "checking")
	return (
		<li
			data-testid="request-row"
			data-commitment={request.commitment.toString()}
			data-status={state}
			className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5"
		>
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<span className="font-mono text-meta text-ink-2">Request {shortHex(labelHex(request.commitment))}</span>
				{answer?.status === "paid" ? (
					<span className="flex flex-wrap items-center gap-2">
						<Amount exact value={answer.amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />
						{answer.final ? <StateBadge tone="ok">Paid</StateBadge> : <StateBadge tone="wait">Paid, not final yet</StateBadge>}
					</span>
				) : state === "waiting" ? (
					<StateBadge tone="wait">Waiting for payment</StateBadge>
				) : state === "unknown" ? (
					<StateBadge tone="bad">Status unknown</StateBadge>
				) : (
					<StateBadge tone="neutral">Checking</StateBadge>
				)}
			</div>
			{/* Shown until a payment is read, so a status that cannot be read keeps the code at hand. */}
			{state === "paid" ? null : <CopyButton text={formatRequestCode(source.deployment.token, request)}>Copy code</CopyButton>}
		</li>
	)
}

/** Every request the account's wallet holds the code of. */
export function Requests({ account }: { account: AztecAddress }) {
	const { aztec, refusal, source } = useApp()
	const refused = refusal("requestCodes")
	const codes = useRequestCodes(aztec, account, refused === null)
	if (refused)
		return (
			<Callout tone="attn" title="Your requests are hidden from this page">
				{refused === "NOT_GRANTED" ? NOT_GRANTED : pageMessageOf(refused, pageOffers(source.deployment))}
			</Callout>
		)
	if (codes.isPending)
		return (
			<Loading status="Reading your requests…" paused={codes.isPaused}>
				<SkeletonRow lead="h-5 w-40" />
			</Loading>
		)
	if (codes.isError)
		return codeOf(codes.error) === "EVENTS_UNREADABLE" ? (
			<div data-testid="requests-unreadable">
				<Callout tone="attn" title="Request codes are not listed here yet">
					{pageMessageOf("EVENTS_UNREADABLE", pageOffers(source.deployment))}
				</Callout>
			</div>
		) : (
			<Callout tone="bad" title="We could not read your requests" role="alert">
				<p>{pinFailure(codes.error) ?? WALLET_READ_FAILED}</p>
				<div className="mt-2">
					<ActionButton onClick={() => void codes.refetch()}>Try again</ActionButton>
				</div>
			</Callout>
		)
	if (codes.data.length === 0)
		return (
			<EmptyState title="No payment requests yet">A request gives you a code that anyone can pay from a public balance.</EmptyState>
		)
	return (
		<ul aria-label="Requests" className="grid gap-2">
			{codes.data.map((r) => (
				<RequestRow key={r.commitment.toString()} request={r} />
			))}
		</ul>
	)
}
