import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import type { Hex } from "viem"
import { useApp } from "../../app/context"
import { requestCodesQuery, requestsKey, useRequestCodes } from "../../app/queries"
import { codeOf, REQUEST_CODE_MESSAGES } from "../../data/errors"
import { inputPrompt } from "../../data/parse"
import { changesOf } from "../../data/pending"
import type { Timer } from "../../data/ports"
import { formatRequestCode, type OpenedRequest, parseRequestCode } from "../../data/request-code"
import type { AztecAddress } from "../../data/stack-types"
import { ActionButton, Callout, CopyButton, Field, labelHex, shortHex } from "../../ui"
import { ActionShell, AmountField, bound, HeldElsewhereWarning, useAction, useAmount, useFactsOf, useSendClosed } from "./shared"

export const CODE_PRIVACY =
	"The code does not show your address or your label. Timing or the amount can still link the payment to you when you unshield it."

export const PAYMENT_PUBLIC = "Public: your address and the amount. The recipient stays private."

const CAP = "text-cap font-bold tracking-[0.06em] text-ink-3 uppercase"

/** How long the dialog waits for the wallet to list a new code: the wallet reads its events on its own schedule. */
export const FIND_CODE_MS = 120_000
const FIND_POLL_MS = 3_000

type Finding = { kind: "finding" } | { kind: "found"; commitment: bigint } | { kind: "timeout" } | { kind: "unreadable" }

const EXPIRED = Symbol("expired")

/**
 * `read` again until it names the code, says the wallet cannot list codes, or `timer` passes the limit,
 * even mid-read: a wallet call that never settles still ends the wait. `null` once `signal` aborts.
 */
async function findCode(
	read: () => Promise<OpenedRequest | "unreadable" | null>,
	timer: Timer,
	signal: AbortSignal,
): Promise<Finding | null> {
	const deadline = timer.now() + FIND_CODE_MS
	const expired = timer.sleep(FIND_CODE_MS, signal).then((): typeof EXPIRED => EXPIRED)
	for (;;) {
		const outcome = await Promise.race([read(), expired])
		if (signal.aborted) return null
		if (outcome === EXPIRED || (outcome === null && timer.now() >= deadline)) return { kind: "timeout" }
		if (outcome === "unreadable") return { kind: "unreadable" }
		if (outcome !== null) return { kind: "found", commitment: outcome.commitment }
		if (!(await timer.sleep(FIND_POLL_MS, signal))) return null
	}
}

/**
 * Reads the account's codes until one is the opening `txHash` sent, through the list's own query so the list
 * shows it too. Only the commitment is kept: the code is read from that query where it is shown.
 */
function useFoundRequest(account: AztecAddress, txHash: Hex): Finding {
	const { aztec, source } = useApp()
	const client = useQueryClient()
	const [found, setFound] = useState<Finding>({ kind: "finding" })
	useEffect(() => {
		const stop = new AbortController()
		const read = () =>
			client.fetchQuery({ ...requestCodesQuery(aztec, account), staleTime: 0 }).then(
				(codes) => codes.find((c) => c.txHash === txHash.toLowerCase()) ?? null,
				(err: unknown) => (codeOf(err) === "EVENTS_UNREADABLE" ? ("unreadable" as const) : null),
			)
		void findCode(read, source.timer, stop.signal).then((f) => f && setFound(f))
		return () => stop.abort()
	}, [account, txHash, aztec, client, source])
	return found
}

/** The new request's code once the wallet lists it, as text, never markup. */
function OpenedCode({ account, txHash }: { account: AztecAddress; txHash: Hex }) {
	const { aztec, source } = useApp()
	const found = useFoundRequest(account, txHash)
	const listed = useRequestCodes(aztec, account, found.kind === "found").data
	const request = found.kind === "found" ? listed?.find((r) => r.commitment === found.commitment) : undefined
	if (found.kind === "unreadable")
		return (
			<Callout tone="attn" title="The request is open, but its code cannot be shown" role="alert">
				Your Aztec wallet can't list request codes yet, so this page cannot read the new code back. It shows under Requests once
				your wallet can list it.
			</Callout>
		)
	if (found.kind === "timeout")
		return (
			<Callout tone="bad" title="Your wallet has not listed the code yet" role="alert">
				The request is open, but your wallet did not list its code within two minutes. It shows under Requests once your wallet
				finds it; Refresh reads it again.
			</Callout>
		)
	if (request === undefined)
		return (
			<Callout tone="wait" busy role="status" title="Waiting for your wallet to list the code">
				Your wallet reads the request back from the chain, which usually takes a few seconds.
			</Callout>
		)
	const code = formatRequestCode(source.deployment.token, request)
	return (
		<div className="grid gap-2">
			<p className={CAP}>Request code</p>
			<code
				data-testid="request-code"
				className="block rounded-control bg-glass-2 px-2.5 py-2 font-mono text-meta [overflow-wrap:anywhere]"
			>
				{code}
			</code>
			<CopyButton text={code}>Copy code</CopyButton>
			<Callout tone="attn" title="What the code shows">
				{CODE_PRIVACY}
			</Callout>
			<p className="text-xs text-ink-3">Anyone holding the code can pay it once. It also shows under Requests.</p>
		</div>
	)
}

/** Opens a request to this account and shows its code once the wallet lists it. */
export function RequestDialog({ account, onClose }: { account: AztecAddress; onClose(): void }) {
	const { aztec, live } = useApp()
	const act = useAction(account)
	const closed = useSendClosed(account)("openRequest")
	const open = () => {
		const on = bound(live, account, act)
		if (!on) return
		const summary = [{ key: "opens", term: "Opens", value: "A payment request to this account" }]
		const r = { action: "openRequest", summary, amount: 0n, changes: changesOf("openRequest", 0n) } as const
		void act.send(r, (guard) => aztec.openRequest(account, guard(on)))
	}
	const done = "The request is open."
	return (
		<ActionShell
			title="Request a payment"
			description="Creates a code that anyone can pay from a public balance. The payment arrives under Public notes, with a new label; Unshield moves it to your public balance."
			action="request"
			state={act.state}
			onClose={onClose}
			done={done}
			unread={done}
			after={({ txHash }) => (txHash ? <OpenedCode account={account} txHash={txHash} /> : null)}
		>
			<p className="text-meta text-ink-2">
				Your Aztec wallet proves the request, then this page shows its code to send to whoever pays.
			</p>
			<ActionButton variant="primary" disabledReason={closed} onClick={open}>
				Create the code
			</ActionButton>
		</ActionShell>
	)
}

/** Pays a pasted code from the public balance, at most `available`. */
export function PayRequestDialog({ account, amount: available, onClose }: { account: AztecAddress; amount: bigint; onClose(): void }) {
	const { aztec, live, source } = useApp()
	const client = useQueryClient()
	const [text, setText] = useState("")
	const parsed = parseRequestCode(text, source.deployment.token)
	const amount = useAmount(available)
	const act = useAction(account)
	const facts = useFactsOf()
	const closed = useSendClosed(account)("payRequest")
	const pay = () => {
		const value = amount.amount
		if (!parsed.ok || value === null) return
		const { code } = parsed
		const summary = [facts.amount(value), { key: "request", term: "Request", value: shortHex(labelHex(code.commitment)), mono: true }]
		const on = bound(live, account, act)
		// The new note is this account's only when it pays one of its own requests, as its listed codes tell.
		const own = client.getQueryData<OpenedRequest[]>(requestsKey(account))?.some((o) => o.commitment === code.commitment) === true
		const changes = changesOf("payRequest", value).filter((c) => own || c.kind !== "new-public-note")
		const r = { action: "payRequest", summary, amount: value, changes } as const
		if (on) void act.send(r, (guard) => aztec.payRequest(account, { code, amount: value }, guard(on)))
	}
	return (
		<ActionShell
			title="Pay a request"
			description="Pays a request code from your public balance. The recipient stays private and receives it under Public notes, with a new label."
			action="pay-request"
			state={act.state}
			onClose={onClose}
			done="Paid. The recipient's wallet finds it under Public notes."
		>
			<HeldElsewhereWarning account={account} />
			<Field
				label="Request code"
				value={text}
				onValue={setText}
				error={text === "" || parsed.ok ? undefined : REQUEST_CODE_MESSAGES[parsed.reason]}
				hint="Paste the code you were sent. It starts with ppreq2:."
			/>
			<AmountField field={amount} />
			<Callout tone="attn" title="What this payment shows">
				{PAYMENT_PUBLIC}
			</Callout>
			<ActionButton
				variant="primary"
				disabledReason={closed}
				prompt={inputPrompt(text, parsed.ok, "request code") ?? amount.prompt}
				onClick={pay}
			>
				Pay
			</ActionButton>
		</ActionShell>
	)
}
