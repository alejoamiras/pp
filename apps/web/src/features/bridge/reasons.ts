import { useApp, usePageMessage, useSignerVerdict } from "../../app/context"
import { isBuildRefusal } from "../../data/capabilities"
import type { AztecAddress } from "../../data/stack-types"
import { signerReason } from "./SignerStop"

/**
 * Why a claim into `recipient` cannot go now: the page's verdict on the enclave signer that seals it, a build that
 * refuses every claim, then its other Aztec sends, as the driver refuses it (a send or claim out, a send from that
 * account that may still land, or the finality wait). `undefined` when it may go.
 */
export function useClaimReason() {
	const { tx, refusal } = useApp()
	const say = usePageMessage()
	const signer = signerReason(useSignerVerdict().verdict)
	const claim = refusal("claim")
	return (recipient: AztecAddress | null | undefined): string | undefined => {
		if (signer !== undefined) return signer
		if (claim !== null && isBuildRefusal(claim)) return say(claim)
		const code = recipient ? tx.claimBlocked(recipient) : null
		return code === null ? undefined : say(code)
	}
}
