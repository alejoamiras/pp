import { useState } from "react"
import { type Address, type Hash, isAddressEqual } from "viem"
import { useApp, useSignerVerdict } from "../../app/context"
import { useLive } from "../../app/live"
import { offersCollect } from "../../data/capabilities"
import { messageOf } from "../../data/errors"
import type { Deployment, ExitView } from "../../data/ports"
import { ActionButton, Amount, Callout, Facts, Modal, shortHex } from "../../ui"
import { SignerStop, signerReason } from "../bridge/SignerStop"
import { SwitchNetwork } from "../connect/SwitchNetwork"

/** The sender a confirmed collect is bound to; `asOwner` is the user's explicit yes to sending from the pool owner's address. */
export interface CollectFrom {
	sender: Address
	chainId: number
	demo: boolean
	asOwner: boolean
}

export const sameAddress = (a: Address | null, b: Address | null): boolean => a !== null && b !== null && isAddressEqual(a, b)

/**
 * Whether a collect from `sender` that pays `payees` links the pool owner `owner` to another address: the one collect
 * that needs the user's yes. A payee collecting its own exit adds no link, the owner included: the ticket names it.
 */
export const linksOwner = (owner: Address | null, sender: Address | null, payees: readonly Address[]): boolean =>
	sameAddress(owner, sender) && payees.some((p) => !sameAddress(sender, p))

export const DEMO_NOTE = "Sent from the local demo's dev account, with no wallet prompt."

/** Why this page offers no Collect at all: where it offers no exit, it holds no co-signer its registry accepts. */
export const cannotCollect = (d: Pick<Deployment, "checkedHub" | "noExitCosigner">): string | undefined =>
	offersCollect(d) ? undefined : messageOf("COSIGNER_MISSING")

/**
 * Why every Collect is closed now: the page offers none, or its verdict on the enclave signer stands, where that signer
 * co-signs each collect. `undefined` while they are open.
 */
export function useCollectClosed(): string | undefined {
	const { source } = useApp()
	const signer = signerReason(useSignerVerdict().verdict)
	return cannotCollect(source.deployment) ?? signer
}

export function refusal(sender: Address | null, chainOk: boolean, ownerUnaccepted: boolean): string | undefined {
	if (sender === null) return messageOf("NO_SENDER")
	if (!chainOk) return messageOf("CHAIN_MISMATCH")
	return ownerUnaccepted ? "Collect from another account, or confirm the public link first." : undefined
}

/**
 * The payee collecting its own exit adds no link: the ticket already names it. `count`: the exits one
 * review collects, all paying `payee`; `label`: whether any of them names a label; `owner`: whether `payee` is the
 * pool owner's address.
 */
export function LinkNote({
	sender,
	payee,
	label,
	count = 1,
	owner = false,
}: {
	sender: Address
	payee: Address
	label: boolean
	count?: number
	owner?: boolean
}) {
	if (isAddressEqual(sender, payee)) return null
	const to = owner ? `your pool owner's address ${payee}` : payee
	return (
		<Callout tone="attn" title="This links two addresses in public">
			{count > 1 ? (
				<>
					The {count} collects are one transaction from {sender} that pays {to}
					{label ? " under the labels listed" : ""}, so anyone can see them together on Ethereum.
				</>
			) : (
				<>
					The collect is a transaction from {sender} that pays {to}
					{label ? " under this label" : ""}, so anyone can see them together on Ethereum.
				</>
			)}
			{owner ? " Collecting from that address instead adds no link." : null}
		</Callout>
	)
}

/**
 * In every collect review, whoever sends it: the page knows only the bridges it sent itself, so it never calls a sender
 * clear of one.
 */
export function EntryNote({ count = 1 }: { count?: number }) {
	const [these, exits] = count > 1 ? ["these collects", "these exits"] : ["this collect", "this exit"]
	return (
		<p className="text-sm text-ink-2" data-testid="collect-entry-note">
			If the account sending {these} ever sent a bridge in, collecting from it ties that bridge to {exits} in public. Collect from an
			account that did not.
		</p>
	)
}

export function OwnerBlock(p: {
	sender: Address
	payee: Address
	label: boolean
	count?: number
	accepted: boolean
	onAccept(yes: boolean): void
}) {
	const these = (p.count ?? 1) > 1 ? `these ${p.count} exits ` : ""
	const labels = these ? " and the labels listed" : " and this label"
	return (
		<Callout tone="bad" title="This is your pool owner's address">
			<p>
				Collecting {these}from it links the pool owner to this payee{p.label ? labels : ""} on Ethereum, publicly and permanently.
				Collect from another funded Ethereum account instead.
			</p>
			<label className="mt-2 flex items-start gap-2">
				<input
					type="checkbox"
					data-testid="collect-owner-override"
					className="mt-1"
					checked={p.accepted}
					onChange={(e) => p.onAccept(e.target.checked)}
				/>
				<span>
					Collect {these}from the pool owner's address {p.sender} anyway. I understand this links it to {p.payee} in public, and
					that the link is permanent.
				</span>
			</label>
		</Callout>
	)
}

export function TxHashes({ hashes }: { hashes: readonly Hash[] }) {
	return hashes.map((h, i) => (
		<span key={h}>
			{i > 0 ? ", " : null}
			<span className="font-mono" title={h}>
				{shortHex(h)}
			</span>
		</span>
	))
}

/** The earlier collects that may still pay the exit out, by transaction and, without one, as unread. */
function EarlierCollects({ earlier, unread }: { earlier: readonly Hash[]; unread: boolean }) {
	if (earlier.length === 0 && !unread) return null
	const one = earlier.length === 1
	return (
		<Callout tone="attn" title="An earlier collect may still pay this out">
			{earlier.length > 0 ? (
				<>
					{one ? "Transaction" : "Transactions"} <TxHashes hashes={earlier} /> {one ? "has" : "have"} not been read as paid or
					failed.{" "}
				</>
			) : null}
			{unread ? "This page could not read whether an earlier collect went out. " : null}
			Refresh first: if one lands, this collect fails but still costs gas.
		</Callout>
	)
}

/**
 * The collect's sender and payee, read live, before anything is sent. A sender other than the payee
 * is said to be linked to it; the signed-in pool owner's address is refused unless the user accepts
 * that link for that exact address.
 */
export function CollectReview({
	view,
	earlier,
	unread,
	onClose,
	onConfirm,
}: {
	view: ExitView
	/** The earlier collects' transactions that may still pay this exit out. */
	earlier: readonly Hash[]
	/** Whether an earlier collect with no transaction the page knows of may still pay it out. */
	unread: boolean
	onClose(): void
	onConfirm(from: CollectFrom): void
}) {
	const { source, live } = useApp()
	useLive(live)
	const ctx = live.context()
	const [accepted, setAccepted] = useState<Address | null>(null)
	const { ticket } = view
	const sender = ctx.account
	const ownerLink = linksOwner(ctx.owner, sender, [ticket.payee])
	const asOwner = ownerLink && sameAddress(accepted, sender)
	const label = ticket.kind === "ragequit"
	const reason = useCollectClosed() ?? refusal(sender, ctx.chainId === source.deployment.chainId, ownerLink && !asOwner)
	return (
		<Modal
			open
			onOpenChange={(open) => !open && onClose()}
			title="Collect on Ethereum"
			description="One Ethereum transaction pays this exit out. Check who sends it before you confirm."
			data-testid="collect-review"
		>
			<Facts
				facts={[
					{ key: "from", term: "Sent from", value: sender ?? "No Ethereum account", mono: sender !== null },
					{ key: "payee", term: "Pays", value: ticket.payee, mono: true },
					{
						key: "amount",
						term: "Amount",
						value: (
							<Amount exact value={ticket.amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />
						),
					},
				]}
			/>
			{ctx.demo && source.l1.demo ? <p className="text-xs text-ink-3">{DEMO_NOTE}</p> : null}
			<SignerStop />
			<EarlierCollects earlier={earlier} unread={unread} />
			{sender === null ? null : ownerLink ? (
				<OwnerBlock
					sender={sender}
					payee={ticket.payee}
					label={label}
					accepted={asOwner}
					onAccept={(yes) => setAccepted(yes ? sender : null)}
				/>
			) : (
				<LinkNote sender={sender} payee={ticket.payee} label={label} owner={sameAddress(ctx.owner, ticket.payee)} />
			)}
			<EntryNote />
			<div className="flex flex-wrap gap-2">
				<ActionButton onClick={onClose}>Back</ActionButton>
				<ActionButton
					variant="primary"
					disabledReason={reason}
					onClick={() =>
						sender !== null && ctx.chainId !== null && onConfirm({ sender, chainId: ctx.chainId, demo: ctx.demo, asOwner })
					}
				>
					Collect
				</ActionButton>
				<SwitchNetwork variant="secondary" />
			</div>
		</Modal>
	)
}
