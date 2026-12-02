/**
 * Reads a `start`-paged token view to the end: `private_balances_by_label` returns up to 16 entries
 * and `private_notes_by_label` up to 10, from index `start`. A short page is the last one. The page
 * count is bounded, since the answer is contract- and wallet-controlled.
 */
export const BALANCES_PAGE = 16
export const NOTES_PAGE = 10
const MAX_PAGES = 64

/** `complete` is false when the bound stopped the read with entries still to come. */
export async function readAllPages<T>(
	page: (start: number) => Promise<readonly T[]>,
	size: number,
): Promise<{ items: T[]; complete: boolean }> {
	const items: T[] = []
	for (let i = 0; i < MAX_PAGES; i++) {
		const got = await page(items.length)
		items.push(...got.slice(0, size))
		if (got.length < size) return { items, complete: true }
	}
	// Every page was full: one more read tells an exact fit from a cut.
	return { items, complete: (await page(items.length)).length === 0 }
}
