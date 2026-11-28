/**
 * The steps of parts `fork` and `send-faults`, in the order each runs them; a part fails unless it ran
 * exactly its list. Imports nothing, so `rehearse <part> --list` reads it without the pool checkout.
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
