import { useRef, useState } from "react"
import { useApp } from "../../app/context"
import { useLive } from "../../app/live"
import { chainName } from "../../data/chain"
import { ActionButton, Callout } from "../../ui"

/** The wallet's network when it has said one other than the app's, else `null`. */
function useOtherChain(): number | null {
	const { live, source } = useApp()
	const { chainId } = useLive(live)
	return chainId !== null && chainId !== source.deployment.chainId ? chainId : null
}

/**
 * Asks the wallet to switch to the app's network, adding it first where the build allows. Shown only
 * while the wallet is on another network: the page learns of a switch from the wallet's chainChanged,
 * never from the request's answer. A no leaves everything as it was.
 */
export function SwitchNetwork({ variant = "primary" }: { variant?: "primary" | "secondary" }) {
	const { source } = useApp()
	const other = useOtherChain()
	// Kept per network, so a later move to another network starts clean; only the latest request's answer lands.
	const [ask, setAsk] = useState<{ id: number; on: number; state: "asking" | "manual" } | null>(null)
	const latest = useRef(0)
	if (other === null) return null
	const state = ask?.on === other ? ask.state : "idle"
	const target = chainName(source.deployment.chainId)
	const request = async () => {
		const id = ++latest.current
		setAsk({ id, on: other, state: "asking" })
		const outcome = await source.l1.switchChain().catch(() => "manual" as const)
		setAsk((now) => (now?.id !== id ? now : outcome === "manual" ? { id, on: other, state: "manual" } : null))
	}
	return (
		<div className="grid justify-items-start gap-1">
			<ActionButton
				variant={variant}
				data-testid="switch-network"
				disabledReason={state === "asking" ? "Waiting for your Ethereum wallet…" : undefined}
				onClick={() => void request()}
			>
				Switch to {target}
			</ActionButton>
			{state === "manual" ? (
				<p className="text-xs text-ink-3" role="status">
					Your wallet did not switch from here. Open it to answer any request it shows, or switch it to {target} there.
				</p>
			) : null}
		</div>
	)
}

/** Why the next step waits while the wallet is on another network, with the switch; nothing otherwise. */
export function WrongNetwork({ then }: { then: string }) {
	const { source } = useApp()
	const other = useOtherChain()
	if (other === null) return null
	return (
		<Callout tone="attn" title="Your Ethereum wallet is on another network">
			<p>
				It is on {chainName(other)}. Switch it to {chainName(source.deployment.chainId)}, then {then}.
			</p>
			<div className="mt-2">
				<SwitchNetwork />
			</div>
		</Callout>
	)
}
