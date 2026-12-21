import type { PublicTarget } from "./target"

/**
 * Whether `t`'s build bundles an exit co-signer as `#exit-cosigner`: the dev-key signer, only where the demo sender is,
 * on the local stack. The page refuses every exit of any other build before its send: its burn would land on Aztec
 * with nothing to co-sign the settle on Ethereum.
 */
export const bundlesExitCosigner = (t: Pick<PublicTarget, "stack">): boolean => Boolean(t.stack?.demoSender)
