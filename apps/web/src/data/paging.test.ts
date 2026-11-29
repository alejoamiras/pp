import { describe, expect, test, vi } from "vitest"
import { readAllPages } from "./paging"

/** A view whose successive pages hold `sizes` entries, numbered by their index. */
const view = (sizes: number[]) => vi.fn(async (start: number) => Array.from({ length: sizes.shift() ?? 0 }, (_, i) => start + i))

describe("reading a paged view to the end", () => {
	test("reads full pages from where the last one ended, and stops at the first short page", async () => {
		const page = view([4, 4, 1, 4])
		expect(await readAllPages(page, 4)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
		expect(page.mock.calls).toEqual([[0], [4], [8]])
	})

	test("reads a view that never ends to 64 pages", async () => {
		const page = vi.fn(async (start: number) => [start, start + 1])
		expect(await readAllPages(page, 2)).toHaveLength(128)
		expect(page).toHaveBeenCalledTimes(64)
	})
})
