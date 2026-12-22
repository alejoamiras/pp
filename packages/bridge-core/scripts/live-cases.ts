/**
 * The record cases the nightly `policy-recordings` suite makes, each as the recordings it writes in its title's order:
 * the shapes no other live suite sends. stack-x (`policy.stack.test.ts`) sends claims, a transfer to self, the pair
 * exit, a ragequit and identical exits; the experimental browser suite (`apps/web/e2e/experimental/screened-send.spec.ts`)
 * a transfer to another account. The suite's pinned count is this list's length.
 */
export const LIVE_CASES: readonly (readonly string[])[] = [
	["s1-exit-private", "s2-exit-private"],
	["s1-transfer-pair"],
	["s1-transfer-labels"],
	["s1-unrelated-logs", "s2-unrelated-logs"],
]
