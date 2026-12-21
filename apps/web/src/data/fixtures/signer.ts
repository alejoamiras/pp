import { BridgeFailure, codeOf, type UiCode } from "../errors"
import { signerCheck } from "../signer-verdict"
import type { World } from "./world"

/**
 * The enclave signer's key read, as a sealing build makes it, through the page's one check: it fails with the world's
 * `signerFails`, and passes while that is unset.
 */
export function fixtureSigner(w: World) {
	return signerCheck(
		async () => {
			const code = w.s.signerFails
			if (code !== undefined) throw new BridgeFailure(code as UiCode)
		},
		{ timer: w.timer, classify: codeOf, timedOut: () => new BridgeFailure("SIGNER_CHECK_TIMED_OUT") },
	)
}
