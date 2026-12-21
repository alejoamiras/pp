import { useApp, usePageMessage, useSignerVerdict } from "../../app/context"
import type { AztecAddress } from "../../data/stack-types"
import { signerReason } from "./SignerStop"

/**
 * Why a claim into `recipient` cannot go now: the page's verdict on the enclave signer that seals it, then its other
 * Aztec sends, as the driver refuses it (a send or claim out, a send from that account that may still land, or the
 * finality wait). `undefined` when it may go.
 */
export function useClaimReason() {
	const { tx } = useApp()
	const say = usePageMessage()
	const signer = signerReason(useSignerVerdict().verdict)
	return (recipient: AztecAddress | null | undefined): string | undefined => {
		if (signer !== undefined) return signer
		const code = recipient ? tx.claimBlocked(recipient) : null
		return code === null ? undefined : say(code)
	}
}
