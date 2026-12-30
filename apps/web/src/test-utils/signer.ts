import { SignerUnreachable } from "@pp/bridge-core/policy-signer"
import type { SealerEnclave } from "../data/adapters/claim-s1"
import type { SignerWatch } from "../data/signer-verdict"

/** A watch whose verdict is always clear, for a sealer test that does not read it. */
export const QUIET_WATCH: SignerWatch = {
	verdict: () => null,
	checking: () => false,
	subscribe: () => () => {},
	check: async () => {},
}

/**
 * Another step through `enclave`'s signer, a Collect's co-signing say, that finds the signer gone after the step under
 * test checked it: the page's verdict turns unreachable.
 */
export async function signerGoneElsewhere(enclave: Pick<SealerEnclave, "signing">): Promise<void> {
	const step = enclave.signing()
	await step.signer("{}")
	step.failed(new SignerUnreachable())
}
