import { useApp, usePageMessage } from "../../app/context"
import { useLive } from "../../app/live"
import { chainName } from "../../data/chain"
import { messageOf } from "../../data/errors"
import { ActionButton, Callout } from "../../ui"
import { WrongNetwork } from "./SwitchNetwork"

/** Why Sign in waits while the wallet has not told the page its network: the signature would be refused. */
export const NETWORK_UNKNOWN = "Your wallet has not said which network it is on yet. Unlock it, or reload the page."

/** Beside a sign-in failure that came once the wallet signed. */
export const SIGNED_NOT_OPENED =
	"Your wallet signed, but that signature only derives your pool keys in this page, so nothing was sent. Signing in again asks your wallet to sign again."

/** Signed out, signing, or failed: the chain is checked before the derivation signature is asked for. */
export function EthereumSignIn() {
	const { eth, live, source } = useApp()
	const say = usePageMessage()
	const { account, chainId } = useLive(live)
	const target = source.deployment.chainId
	const wrongChain = chainId !== null && chainId !== target
	const status = eth.status
	if (status.kind === "signing")
		return (
			<Callout tone="wait" busy role="status" title="Approve the signature in your Ethereum wallet">
				It derives your pool keys in this page. It sends nothing and costs nothing.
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
