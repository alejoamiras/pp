import type { SignerWatch } from "../data/signer-verdict"

/** A watch whose verdict is always clear, for a sealer test that does not read it. */
export const QUIET_WATCH: SignerWatch = {
	verdict: () => null,
	checking: () => false,
	subscribe: () => () => {},
	check: async () => {},
}
