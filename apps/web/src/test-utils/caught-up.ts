import type { AllowListPort, AllowListView } from "../data/ports"

type Listed = Pick<AllowListPort, "current" | "check">

/** `list` with a background load that has always just loaded the lists of the record read last. */
export function caughtUp<L extends Listed>(list: L): L & Pick<AllowListPort, "loaded" | "nextLoad"> {
	let last: AllowListView | null = null
	const current = async () => {
		last = await list.current()
		return last
	}
	return { ...list, current, loaded: async () => ({ view: last, loads: 0 }), nextLoad: async () => null }
}
