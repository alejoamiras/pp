/**
 * The steps of every rehearsal part but `pool1` (operator-steps.ts) and `pause`, in the order each runs
 * them; a part fails unless it ran exactly its list. Imports nothing, so `rehearse <part> --list` reads it
 * without the pool checkout, and the nightly's tests read it, with `pause`'s case names, without the parts.
 */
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
	"stand-in enclave registered, its key in the L2 tree",
	"canary on generation 2, each burn settled co-signed",
	"pause generation 1; generation 2 stays open, its lists watched",
	"both bots stop",
	"fund-sponsor --pay sender from a deployer at 0: to itself, then to another address",
	"fund-sponsor to the L2 deployer, credited exactly, then a rerun that sends nothing",
	"no key left",
	"ASP requests",
	"gas within budgets, per generation",
	"births on a stub token, read back by the watch",
] as const

export const CANARY_FAILURES_STEPS = [
	"deploy, open, bot, stand-in enclave",
	"approval before finality",
	"refused screened exit",
	"exit 3, then --settle co-signed by a second stand-in",
	"interrupted at the screened exit, then --settle",
	"interrupted at the ragequit, then pause",
	"bot stops",
	"no key left",
] as const

type CanaryFailuresStep = (typeof CANARY_FAILURES_STEPS)[number]

/**
 * The cases of part `canary-failures` split in two parts that each set up, stop and check for keys on their own. Every
 * case starts from that setup alone: the refused exit keeps a run root of its own, and the exit-3 and screened-exit
 * cases settle what they burn. The ragequit's pause closes the entries, so it stays last in its part.
 */
export const CANARY_FAILURES_SHARDS = {
	"canary-failures-a": ["approval before finality", "refused screened exit", "exit 3, then --settle co-signed by a second stand-in"],
	"canary-failures-b": ["interrupted at the screened exit, then --settle", "interrupted at the ragequit, then pause"],
} as const satisfies Record<string, readonly CanaryFailuresStep[]>

const CANARY_FAILURES_CASES: readonly CanaryFailuresStep[] = Object.values(CANARY_FAILURES_SHARDS).flat()

/** The steps a part running `cases` takes: the part's own steps, with only those cases, in the part's order. */
export const canaryFailuresSteps = (cases: readonly CanaryFailuresStep[]): CanaryFailuresStep[] =>
	CANARY_FAILURES_STEPS.filter((s) => !CANARY_FAILURES_CASES.includes(s) || cases.includes(s))

/** The cases part `pause` runs at once; the record in pause.ts must hold exactly these. */
export const PAUSE_CASES = [
	"pending-open",
	"nonce-gap",
	"nonce-occupied",
	"finality-timeout",
	"stale-build",
	"older-class",
	"stalled",
	"fee-ceiling",
] as const

/** `pause` split in two parts: the case that waits out the CLI's 30-minute finality budget, and the others. */
export const PAUSE_SHARDS = {
	"pause-finality": ["finality-timeout"],
	"pause-rest": ["pending-open", "nonce-gap", "nonce-occupied", "stale-build", "older-class", "stalled", "fee-ceiling"],
} as const satisfies Record<string, readonly (typeof PAUSE_CASES)[number][]>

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
