import { useMemo, useReducer, useRef } from "react"

/**
 * Exits a Collect all left out in this page load, each with the turn it was last left out in. Held in
 * memory only: a reload forgets them.
 */
export interface LeftOut {
	/** When `key` was last left out, larger for a later one; `undefined` when it was not, or was collected since. */
	turn(key: string): number | undefined
	/** How many times `forget` has run: a Collect all reads it as it starts. */
	era(): number
	/**
	 * Marks `keys` left out now, each later than the one before it, and later than every earlier mark, unless `forget`
	 * ran since `era`: a Collect all that ends after it marks nothing.
	 */
	mark(keys: readonly string[], era: number): void
	clear(keys: readonly string[]): void
	/** Drops every mark. */
	forget(): void
}

export function useLeftOut(): LeftOut {
	const turns = useRef(new Map<string, number>())
	const next = useRef(0)
	const forgets = useRef(0)
	const [, rerender] = useReducer((n: number) => n + 1, 0)
	return useMemo(
		() => ({
			turn: (key) => turns.current.get(key),
			era: () => forgets.current,
			mark(keys, era) {
				if (era !== forgets.current) return
				for (const k of keys) turns.current.set(k, next.current++)
				if (keys.length > 0) rerender()
			},
			clear(keys) {
				let changed = false
				for (const k of keys) changed = turns.current.delete(k) || changed
				if (changed) rerender()
			},
			forget() {
				forgets.current++
				if (turns.current.size === 0) return
				turns.current.clear()
				rerender()
			},
		}),
		[],
	)
}
