import { useMemo, useReducer, useRef } from "react"

/**
 * Exits a Collect all left out in this page load, each with the turn it was last left out in. Held in
 * memory only: a reload forgets them.
 */
export interface LeftOut {
	/** When `key` was last left out, larger for a later one; `undefined` when it was not, or was collected since. */
	turn(key: string): number | undefined
	/** Marks `keys` left out now, each later than the one before it, and later than every earlier mark. */
	mark(keys: readonly string[]): void
	clear(keys: readonly string[]): void
}

export function useLeftOut(): LeftOut {
	const turns = useRef(new Map<string, number>())
	const next = useRef(0)
	const [, rerender] = useReducer((n: number) => n + 1, 0)
	return useMemo(
		() => ({
			turn: (key) => turns.current.get(key),
			mark(keys) {
				for (const k of keys) turns.current.set(k, next.current++)
				if (keys.length > 0) rerender()
			},
			clear(keys) {
				let changed = false
				for (const k of keys) changed = turns.current.delete(k) || changed
				if (changed) rerender()
			},
		}),
		[],
	)
}
