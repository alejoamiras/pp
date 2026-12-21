import { useApp, usePageMessage } from "../../app/context"
import type { AztecAddress } from "../../data/stack-types"

/**
 * Why a claim into `recipient` waits for the page's other Aztec sends, as the driver refuses it: a send
 * or claim out, a send from that account that may still land, or the finality wait. `undefined` when it may go.
 */
export function useClaimReason() {
	const { tx } = useApp()
	const say = usePageMessage()
	return (recipient: AztecAddress | null | undefined): string | undefined => {
		const code = recipient ? tx.claimBlocked(recipient) : null
		return code === null ? undefined : say(code)
	}
}
