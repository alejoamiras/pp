/**
 * Reads a `start`-paged token view to the end: `private_balances_by_label` returns up to 16 entries
 * and `private_notes_by_label` up to 10, from index `start`. A short page is the last one. The page
 * count is bounded, since the answer is contract- and wallet-controlled.
 */
export const BALANCES_PAGE = 16
export const NOTES_PAGE = 10
/** Pages in one batch: 1,024 labels of 16. */
export const BATCH_PAGES = 64

/**
 * How far one read goes: `batches` × `BATCH_PAGES` pages, always from the first entry, since an entry's
 * index moves when an earlier one goes; `signal` stops it before its next page.
 */
export type PagesRead = { batches?: number; signal?: AbortSignal }

/** `complete` is false when the bound stopped the read with entries still to come. */
export async function readAllPages<T>(
	page: (start: number) => Promise<readonly T[]>,
	size: number,
	{ batches = 1, signal }: PagesRead = {},
): Promise<{ items: T[]; complete: boolean }> {
	const items: T[] = []
	for (let i = 0; i < batches * BATCH_PAGES; i++) {
		signal?.throwIfAborted()
		const got = await page(items.length)
		items.push(...got.slice(0, size))
		if (got.length < size) return { items, complete: true }
	}
	signal?.throwIfAborted()
	// Every page was full: one more read tells an exact fit from a cut.
	return { items, complete: (await page(items.length)).length === 0 }
}
