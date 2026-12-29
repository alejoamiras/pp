import { describe, expect, test, vi } from "vitest"
import { readAllPages } from "./paging"

/** A view whose successive pages hold `sizes` entries, numbered by their index. */
const view = (sizes: number[]) => vi.fn(async (start: number) => Array.from({ length: sizes.shift() ?? 0 }, (_, i) => start + i))

describe("reading a paged view to the end", () => {
	test("reads full pages from where the last one ended, and stops at the first short page", async () => {
		const page = view([4, 4, 1, 4])
		expect(await readAllPages(page, 4)).toEqual({ items: [0, 1, 2, 3, 4, 5, 6, 7, 8], complete: true })
		expect(page.mock.calls).toEqual([[0], [4], [8]])
	})

	test("reads a view that never ends to 64 pages and says it is cut; one that ends exactly there is whole", async () => {
		const page = vi.fn(async (start: number) => [start, start + 1])
		const cut = await readAllPages(page, 2)
		expect([cut.items.length, cut.complete]).toEqual([128, false])
		expect(page).toHaveBeenCalledTimes(65)
		const fit = await readAllPages(view(Array<number>(64).fill(2)), 2)
		expect([fit.items.length, fit.complete]).toEqual([128, true])
	})

	test("reads on from label 0 past 64 pages, 64 more per batch, with one read to tell a fit from a cut", async () => {
		const endless = vi.fn(async (start: number) => [start, start + 1])
		const two = await readAllPages(endless, 2, { batches: 2 })
		expect([two.items.length, two.items.at(-1), two.complete]).toEqual([256, 255, false])
		// A pass over two batches costs 129 page reads: 128 pages and the read past them.
		expect(endless.mock.calls.map(([s]) => s)).toEqual(Array.from({ length: 129 }, (_, i) => i * 2))
		const fit = view(Array<number>(128).fill(2))
		expect(await readAllPages(fit, 2, { batches: 2 })).toMatchObject({ complete: true })
		expect(fit).toHaveBeenCalledTimes(129)
	})

	test("stops before the next page once the read is called off", async () => {
		const stop = new AbortController()
		const page = vi.fn(async (start: number) => {
			if (start === 4) stop.abort()
			return [start, start + 1, start + 2, start + 3]
		})
		await expect(readAllPages(page, 4, { signal: stop.signal })).rejects.toThrow()
		expect(page.mock.calls).toEqual([[0], [4]])
	})
})
