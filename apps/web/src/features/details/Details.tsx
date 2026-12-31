import { useState } from "react"
import { useApp, usePageOffers } from "../../app/context"
import { recoveryPrecise } from "../../app/copy"
import { useLive } from "../../app/live"
import { useAllowList } from "../../app/queries"
import { type AztecAction, buildRefusal, grantNeeds, offersCollect } from "../../data/capabilities"
import { chainName } from "../../data/chain"
import { listPost } from "../../data/list-post"
import { chainAge, bridgeView, REPOSTED_ON_CHANGE } from "../../data/model"
import type { AztecAddress } from "../../data/stack-types"
import { type AztecConnection, accountName } from "../../data/wallet/types"
import { ActionButton, Callout, DetailsDrawer, type Fact, Facts } from "../../ui"
import { NoticeLog } from "../bridge/NoticeLog"

/** Every action by the name the page gives it; the actions one button sends share its name. */
const NAMES: Record<AztecAction, string> = {
	balances: "Read balances",
	notes: "Read notes",
	claim: "Claim a bridge",
	ragequit: "Leave to Ethereum (ragequit)",
	publicBalance: "Read the public balance",
	transferPrivate: "Send privately",
	transferLabels: "Send from several labels",
	// Two labels' notes in one transaction: a send from several labels, which a build may refuse apart from one label's.
	transferPair: "Send from several labels",
	unshield: "Unshield",
	unshieldPair: "Unshield",
	// A checked hub refuses the public withdrawal alone, so it and a label's private ones go by different names.
	exitPublic: "Withdraw to Ethereum from your public balance",
	exitPrivate: "Withdraw from a label",
	exitPrivatePair: "Withdraw from a label",
	shield: "Shield",
	openRequest: "Request a payment",
	payRequest: "Pay a request",
	requestCodes: "Read request codes",
	publicNotes: "Read public notes",
	publicNoteValues: "Read public notes",
	unshieldPublicNotes: "Unshield public notes",
}

/** The grant lines Details shows, in order. */
const GRANTED: readonly AztecAction[] = [
	"balances",
	"claim",
	"ragequit",
	"transferPrivate",
	"transferLabels",
	"unshield",
	"exitPrivate",
	"exitPublic",
	"shield",
	"unshieldPublicNotes",
	"openRequest",
	"payRequest",
]

/**
 * The names the build refuses, read from its refusals, each once: a name whose actions are only partly refused stays
 * off, since its button still sends through the others.
 */
function refusedNames(d: Parameters<typeof buildRefusal>[1]): string[] {
	const actions = Object.keys(NAMES) as AztecAction[]
	const open = new Set(actions.filter((a) => buildRefusal(a, d) === undefined).map((a) => NAMES[a]))
	return [...new Set(actions.map((a) => NAMES[a]).filter((name) => !open.has(name)))]
}

const H3 = "text-cap font-bold tracking-[0.06em] text-ink-3 uppercase"

/** Backticks mark code in the copy. */
function WithCode({ text }: { text: string }) {
	return (
		<>
			{text.split("`").map((part, i) =>
				i % 2 === 1 ? (
					<code key={part} className="font-mono">
						{part}
					</code>
				) : (
					part
				),
			)}
		</>
	)
}

/** The account's name, then its whole address in mono, so it can be read and copied in full. */
function aztecFact(connection: AztecConnection | null, account: AztecAddress | null) {
	if (connection === null || account === null) return "Not connected"
	return (
		<>
			<span className="font-semibold">{accountName(connection, account)}</span>
			<span className="text-ink-3"> · </span>
			<span className="font-mono break-all">{account}</span>
		</>
	)
}

function Deployment() {
	const { source, live, connection, aztecAccount } = useApp()
	const { owner, account } = useLive(live)
	const d = source.deployment
	const facts: Fact[] = [
		{ key: "chain", term: "Ethereum network", value: chainName(d.chainId) },
		{ key: "stage", term: "Token stage", value: d.stage },
		{ key: "portal", term: "Portal (Ethereum)", value: d.portal, mono: true },
		{ key: "hub", term: "Bridge hub (Aztec)", value: d.hub, mono: true },
		{ key: "token", term: "Token (Aztec)", value: d.token, mono: true },
		{ key: "owner", term: "Pool owner", value: owner ?? "Not signed in", mono: owner !== null },
		{ key: "sender", term: "Selected Ethereum account", value: account ?? "None", mono: account !== null },
		{ key: "aztec", term: "Selected Aztec account", value: aztecFact(connection, aztecAccount) },
	]
	return <Facts facts={facts} />
}

/**
 * What the wallet's grant allows, of the actions the build offers, each as its button needs it (`grantNeeds`): the
 * build's own refusals are no grant's, and listed apart.
 */
function Grant() {
	const { refusal, connection, source } = useApp()
	if (!connection) return <p className="text-meta text-ink-3">No Aztec wallet is connected.</p>
	return (
		<ul className="grid gap-1 text-meta text-ink-2" data-testid="wallet-allows">
			{GRANTED.filter((a) => buildRefusal(a, source.deployment) === undefined).map((a) => (
				<li key={a}>
					{NAMES[a]}: {grantNeeds(a).every((n) => refusal(n) === null) ? "allowed" : "not allowed"}
				</li>
			))}
		</ul>
	)
}

/** The actions this build refuses whatever the wallet allows; nothing where it refuses none. */
function PageRefuses() {
	const { deployment } = useApp().source
	const refused = refusedNames(deployment)
	if (refused.length === 0) return null
	return (
		<section className="grid gap-2">
			<h3 className={H3}>What this page doesn't offer</h3>
			<ul className="grid gap-1 text-meta text-ink-2" data-testid="page-refuses">
				{refused.map((name) => (
					<li key={name}>{name}</li>
				))}
			</ul>
		</section>
	)
}

function AllowList() {
	const { source } = useApp()
	const allow = useAllowList(source, true).data
	if (!allow) return <p className="text-meta text-ink-3">Not read yet.</p>
	const { record, nowSec } = allow
	const post = listPost(record)
	if (post !== "posted")
		return (
			<Facts
				facts={[
					{ key: "seq", term: "Sequence", value: `#${record.sequence}` },
					{
						key: "age",
						term: "Posted",
						value:
							post === "resetting"
								? "Not now: the list is being reset; wait for its next post"
								: "Not yet: wait for its first post",
					},
				]}
			/>
		)
	return (
		<Facts
			facts={[
				{ key: "seq", term: "Sequence", value: `#${record.sequence}` },
				{ key: "age", term: "Posted", value: <span title={REPOSTED_ON_CHANGE}>{chainAge(record.rootTime, nowSec).text}</span> },
				// The root a spend proves against, then the two list roots it hashes.
				{ key: "root", term: "Root", value: `0x${record.root.toString(16)}`, mono: true },
				{ key: "pool", term: "Pool root", value: `0x${record.poolRoot.toString(16)}`, mono: true },
				{ key: "birth", term: "Birth root", value: `0x${record.birthRoot.toString(16)}`, mono: true },
			]}
		/>
	)
}

const FORGET_FAILED =
	"Your Aztec wallet may still be connected, or this browser may still keep its bridge records. Try again, or reload the page first."

function Forget() {
	const { forget, source } = useApp()
	const [asking, setAsking] = useState(false)
	const [failed, setFailed] = useState(false)
	const ask = () => {
		setFailed(false)
		setAsking(true)
	}
	const run = () => {
		setFailed(false)
		void forget().then(
			() => setAsking(false),
			(err: unknown) => {
				console.error("[pp] forget failed", err)
				setFailed(true)
			},
		)
	}
	if (!asking) return <ActionButton onClick={ask}>Forget this device</ActionButton>
	return (
		<>
			<Callout tone="attn" title="Forget this device?">
				<p>
					This signs out, disconnects your Aztec wallet and deletes the bridge records this browser keeps. A bridge already on
					Ethereum can be picked up again from your signature and the chain. A bridge your wallet has not sent yet is forgotten:
					if it was sent after all, bridging that note again may revert and cost gas.
					{offersCollect(source.deployment) &&
						" So is a collect the page could not confirm: collecting that exit again may revert and cost gas."}
				</p>
				<div className="mt-2 flex gap-2">
					<ActionButton variant="primary" onClick={run}>
						Forget
					</ActionButton>
					<ActionButton onClick={() => setAsking(false)}>Keep</ActionButton>
				</div>
			</Callout>
			{failed && (
				<Callout tone="bad" title="Forget this device did not finish" role="alert">
					<p>{FORGET_FAILED}</p>
				</Callout>
			)}
		</>
	)
}

export function DetailsButton() {
	const { bridge, source } = useApp()
	const log = bridgeView(bridge.machine, usePageOffers()).log
	return (
		<DetailsDrawer title="Details" description="What this page is connected to and allowed to do." triggerLabel="Details">
			<section className="grid gap-2">
				<h3 className={H3}>Deployment and accounts</h3>
				<Deployment />
			</section>
			<section className="grid gap-2">
				<h3 className={H3}>What the Aztec wallet allows</h3>
				<Grant />
			</section>
			<PageRefuses />
			<section className="grid gap-2">
				<h3 className={H3}>Allow list</h3>
				<AllowList />
			</section>
			<section className="grid gap-2">
				<h3 className={H3}>Bridge log</h3>
				{log.length === 0 ? <p className="text-meta text-ink-3">Nothing yet.</p> : <NoticeLog lines={log} />}
			</section>
			<section className="grid gap-2">
				<h3 className={H3}>Recovery</h3>
				<p className="text-meta text-ink-2" data-testid="recovery-precise">
					<WithCode text={recoveryPrecise(source.deployment)} />
				</p>
			</section>
			<section className="grid gap-2">
				<h3 className={H3}>This device</h3>
				<Forget />
			</section>
		</DetailsDrawer>
	)
}
