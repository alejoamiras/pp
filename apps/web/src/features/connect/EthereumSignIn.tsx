import { useApp, usePageMessage } from "../../app/context"
import { useLive } from "../../app/live"
import type { SignInWait } from "../../app/useEthereum"
import { chainName } from "../../data/chain"
import { messageOf } from "../../data/errors"
import { ActionButton, Callout } from "../../ui"
import { WrongNetwork } from "./SwitchNetwork"

/** Why Sign in waits while the wallet has not told the page its network: the signature would be refused. */
export const NETWORK_UNKNOWN = "Your wallet has not said which network it is on yet. Unlock it, or reload the page."

/** Beside a sign-in failure that came once the wallet signed. */
export const SIGNED_NOT_OPENED =
	"Your wallet answered the sign-in request, and the page sent no transaction. Signing in again asks your wallet to sign again."

const WAITS: Record<SignInWait, { title: string; body: string }> = {
	sharing: {
		title: "Share your account in your Ethereum wallet",
		body: "The page asks which account signs in. A signature comes next.",
	},
	loading: {
		title: "Loading the pool code",
		body: "On a slow connection this can take a minute or two. Your Ethereum wallet asks for a signature next.",
	},
	signing: {
		title: "Approve the signature in your Ethereum wallet",
		body: "It derives your pool keys in this page. It sends nothing and costs nothing.",
	},
	opening: {
		title: "Opening your pool session",
		body: "Your wallet has signed. The page checks the signature and connects to the pool; this sends nothing.",
	},
}

/** Signed out, waiting, or failed: the chain is checked before the derivation signature is asked for. */
export function EthereumSignIn() {
	const { eth, live, source } = useApp()
	const say = usePageMessage()
	const { account, chainId } = useLive(live)
	const target = source.deployment.chainId
	const wrongChain = chainId !== null && chainId !== target
	const status = eth.status
	if (status.kind === "waiting")
		return (
			<Callout tone="wait" busy role="status" title={WAITS[status.on].title}>
				{WAITS[status.on].body}
			</Callout>
		)
	// With a wallet but no account, the click is what asks the wallet, and unlocks a locked one.
	const reason =
		account === null && !source.l1.hasWallet
			? messageOf("NO_SENDER")
			: wrongChain
				? `Switch your wallet to ${chainName(target)} first.`
				: account !== null && chainId === null
					? NETWORK_UNKNOWN
					: undefined
	return (
		<div className="grid justify-items-start gap-3" data-testid="eth-sign-in-panel">
			<p className="text-ink-2">
				Sign in with the Ethereum account that owns your pool notes. Signing derives your pool keys in this page; it sends nothing
				and costs nothing.
			</p>
			<WrongNetwork then="sign in" />
			{status.kind === "error" ? (
				<Callout tone="bad" title="Not signed in" role="alert">
					<p>{say(status.code)}</p>
					{status.signed ? <p>{SIGNED_NOT_OPENED}</p> : null}
				</Callout>
			) : null}
			<ActionButton variant="primary" data-testid="eth-sign-in" disabledReason={reason} onClick={() => void eth.signIn()}>
				{status.kind === "error" ? "Sign in again" : "Sign in with Ethereum"}
			</ActionButton>
		</div>
	)
}
