import type { PublicTarget } from "./target"

/**
 * The exit co-signer `t`'s build bundles as `#exit-cosigner`: the enclave signer's policy where its manifest names that
 * signer, the local stack's in-process enclave where the demo sender is, and none anywhere else.
 */
export const exitCosignerKind = (t: Pick<PublicTarget, "stack">): "policy" | "local" | null =>
	t.stack?.manifest.bridge.signer ? "policy" : t.stack?.demoSender ? "local" : null

/**
 * Whether `t`'s build bundles an exit co-signer (`exitCosignerKind`). The page refuses every exit of any other build
 * before its send: its burn would land on Aztec with nothing to co-sign the settle on Ethereum.
 */
export const bundlesExitCosigner = (t: Pick<PublicTarget, "stack">): boolean => exitCosignerKind(t) !== null
