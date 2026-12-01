import { useApp } from "../../app/context"
import { messageOf } from "../../data/errors"
import type { AztecAddress } from "../../data/stack-types"

/**
 * Why a claim into `recipient` waits for the page's other Aztec sends, as the driver refuses it: a send
 * or claim out, a send from that account that may still land, or the finality wait. `undefined` when it may go.
 */
export function useClaimReason() {
	const { tx } = useApp()
	return (recipient: AztecAddress | null | undefined): string | undefined => {
		const code = recipient ? tx.claimBlocked(recipient) : null
		return code === null ? undefined : messageOf(code)
	}
}
