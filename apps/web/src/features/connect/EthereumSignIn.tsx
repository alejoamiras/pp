import { useApp, usePageMessage } from "../../app/context"
import { useLive } from "../../app/live"
import type { SignInWait } from "../../app/useEthereum"
import { readsOnly } from "../../data/capabilities"
import { chainName, type Signed } from "../../data/chain"
import { messageOf } from "../../data/errors"
import type { Deployment } from "../../data/ports"
import { ActionButton, Callout } from "../../ui"
import { WrongNetwork } from "./SwitchNetwork"

/** Why Sign in waits while the wallet has not told the page its network: the signature would be refused. */
export const NETWORK_UNKNOWN = "Your wallet has not said which network it is on yet. Unlock it, or reload the page."

/** Beside a sign-in failure that came once the wallet answered, by how many of the two prompts it answered. */
export const SIGNED_NOT_OPENED: Record<Signed, string> = {
	1: "Your wallet answered 1 of 2 sign-in requests, and the page sent nothing. The page keeps no signature: signing in again asks for both.",
	2: "Your wallet answered both sign-in requests, and the page sent no transaction. Signing in again asks your wallet to sign both again.",
}

export const SIGN_IN_INTRO =
	"Sign in with the Ethereum account that owns your pool notes. Your wallet asks for two signatures, one after the other: the first opens your pool notes, the second your bridges. Neither sends a transaction or costs gas."

/**
 * What a wallet shows of each payload, as the steps quote it: its primary type and the first words of its purpose.
 * Importing the payloads would load the pool code before sign-in; `sign-in-steps.test.ts` holds each quote to the
 * payload the session signs.
 */
const SHOWN = {
	pool: { type: "SecretDerivation", begins: "This signature is used to deterministically derive application-specific secrets" },
	bridge: { type: "BridgeKeys", begins: "Derive your Label bridge keys" },
} as const

/**
 * The two prompts' steps, the warning first; each asks the user to read the request to its end. The bridge's names
 * the deployment's chain and portal, and claims only where the build can.
 */
export function signingSteps(d: Pick<Deployment, "chainId" | "portal" | "noExitCosigner">) {
	const opens = readsOnly(d) ? "find and track" : "find, track and claim"
	return {
		"signing-pool": {
			title: "Signature 1 of 2: your pool keys",
			body: `Anyone with this signature can spend your pool notes, so sign it only in an app you trust with them. Your wallet shows the privacy pool's own request, ${SHOWN.pool.type}, which begins "${SHOWN.pool.begins}". Scroll it to its end before you confirm. It names no site and no contract, so your wallet may show an address of zeros. It opens your pool notes on every network. It sends nothing and costs no gas. Another text would make other keys, and your notes would not open.`,
		},
		"signing-bridge": {
			title: "Signature 2 of 2: your bridge keys",
			body: `Anyone with this signature can test whether an Aztec account received your bridges, so do not sign it on another site. Your wallet shows a request named ${SHOWN.bridge.type}, which begins "${SHOWN.bridge.begins}". Scroll it to its end before you confirm, and check that it is for ${chainName(d.chainId)} and the contract ${d.portal}; your wallet may show only the contract's first and last characters. It opens the keys that ${opens} your bridges through that contract. It sends nothing, costs no gas and cannot move your pool notes.`,
		},
	}
}

const WAITS: Record<Exclude<SignInWait, "signing-pool" | "signing-bridge">, { title: string; body: string }> = {
	sharing: {
		title: "Share your account in your Ethereum wallet",
		body: "The page asks which account signs in. Two signatures come next.",
	},
	loading: {
		title: "Loading the pool code",
		body: "On a slow connection this can take a minute or two. Your Ethereum wallet asks for two signatures next.",
	},
	opening: {
		title: "Opening your pool session",
		body: "Your wallet answered both. The page checks both answers and connects to the pool; this sends nothing.",
	},
}

/** What the page says while a sign-in waits on `on`. */
function waitOf(on: SignInWait, d: Deployment): { title: string; body: string } {
	return on === "signing-pool" || on === "signing-bridge" ? signingSteps(d)[on] : WAITS[on]
}

/** Signed out, waiting, or failed: the chain is checked before either sign-in signature is asked for. */
export function EthereumSignIn() {
	const { eth, live, source } = useApp()
	const say = usePageMessage()
	const { account, chainId } = useLive(live)
	const target = source.deployment.chainId
	const wrongChain = chainId !== null && chainId !== target
	const status = eth.status
	if (status.kind === "waiting") {
		const wait = waitOf(status.on, source.deployment)
		return (
			<Callout tone="wait" busy role="status" title={wait.title}>
				{/* The bridge's step names its portal in full: one 42-character word, which must wrap on a phone. */}
				<span className="[overflow-wrap:anywhere]">{wait.body}</span>
			</Callout>
		)
	}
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
			<p className="text-ink-2">{SIGN_IN_INTRO}</p>
			<WrongNetwork then="sign in" />
			{status.kind === "error" ? (
				<Callout tone="bad" title="Not signed in" role="alert">
					<p>{say(status.code)}</p>
					{status.signed ? <p>{SIGNED_NOT_OPENED[status.signed]}</p> : null}
				</Callout>
			) : null}
			<ActionButton variant="primary" data-testid="eth-sign-in" disabledReason={reason} onClick={() => void eth.signIn()}>
				{status.kind === "error" ? "Sign in again" : "Sign in with Ethereum"}
			</ActionButton>
		</div>
	)
}
