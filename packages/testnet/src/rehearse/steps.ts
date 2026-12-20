/**
 * The steps of every rehearsal part but `pool1` (operator-steps.ts) and `pause`, in the order each runs
 * them; a part fails unless it ran exactly its list. Imports nothing, so `rehearse <part> --list` reads it
 * without the pool checkout, and the nightly's tests read it, with `pause`'s case names, without the parts.
 */
/**
 * Whether the testnet CLIs co-sign a settle. They cannot yet: the canary's bridge client has no cosigner, so its first
 * settle stops with `COSIGNER_MISSING` before it signs or sends. Until then each step below where a settle would pay
 * asserts that refusal instead, and is named for it; set this once the canary signs, and each must pay again.
 */
export const TESTNET_COSIGNS = false

const settleStep = <P extends string, R extends string>(paid: P, refused: R): P | R => (TESTNET_COSIGNS ? paid : refused)

export const CANARY_STEP = settleStep("canary on generation 2", "canary on generation 2, its settle refused without a cosigner")
export const EXIT_3_SETTLE_STEP = settleStep("exit 3, then --settle", "exit 3, then --settle refused without a cosigner")
export const INTERRUPTED_SETTLE_STEP = settleStep(
	"interrupted at an exit, then --settle",
	"interrupted at an exit, then --settle refused without a cosigner",
)

export const FORK_STEPS = [
	"keys",
	"fund",
	"deploy-pool",
	"verify-deployment --pool-only",
	"asp for both owners",
	"seed, seed --recipient",
	"seed --demo",
	"asp stops",
	"gas within budgets",
	"fund-sponsor --deposit-only, then reruns on its journal and on the chain that deposit nothing",
	"no key left",
] as const

export const SEND_FAULTS_STEPS = [
	"keys",
	"fund through two refusals",
	"deploy-pool refused past the budget",
	"deploy-pool killed mid-deploy",
	"deploy-pool through every fault",
	"verify-deployment --pool-only",
	"no key left",
] as const

export const STACK_STEPS = [
	"stack file and ASP front",
	"addresses",
	"deploy, verify-deployment",
	"bot 1 posts and stops",
	"bot 2 posts",
	"verify-deployment --bot",
	"open",
	"verify-deployment refused on open entries",
	"verify-deployment --opened --bot",
	"generation 2: file, deploy, verify-deployment",
	"generation 2: bot posts beside bot 2",
	"generation 2: verify-deployment --bot, open, --opened --bot",
	CANARY_STEP,
	"pause generation 1; generation 2 stays open, its births counted",
	"both bots stop",
	"fund-sponsor --pay sender from a deployer at 0: to itself, then to another address",
	"fund-sponsor to the L2 deployer, credited exactly, then a rerun that sends nothing",
	"no key left",
	"ASP requests",
	"gas within budgets, per generation",
] as const

export const CANARY_FAILURES_STEPS = [
	"deploy, open, bot",
	"approval before finality",
	"refused self-transfer",
	EXIT_3_SETTLE_STEP,
	INTERRUPTED_SETTLE_STEP,
	"interrupted, then pause",
	"bot stops",
	"no key left",
] as const

/** The cases part `pause` runs at once; the record in pause.ts must hold exactly these. */
export const PAUSE_CASES = [
	"pending-open",
	"nonce-gap",
	"nonce-occupied",
	"finality-timeout",
	"stale-build",
	"stalled",
	"fee-ceiling",
] as const

/** Runs each step in turn and keeps its name; `ran` throws unless the names kept are exactly `list`. */
export function stepsOf<S extends string>(list: readonly S[]) {
	const done: S[] = []
	return {
		step: async <T>(name: S, run: () => Promise<T>): Promise<T> => {
			const out = await run()
			done.push(name)
			return out
		},
		ran: (): S[] => {
			if (done.join(" · ") !== list.join(" · "))
				throw new Error(`the rehearsal ran ${done.join(" · ") || "no step"}; it lists ${list.join(" · ")}`)
			return [...done]
		},
	}
}
