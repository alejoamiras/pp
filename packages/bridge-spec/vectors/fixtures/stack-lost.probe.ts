/**
 * One failing row whose error reaches vitest after a garbage collection, as one did on CI. The row fails
 * inside a per-call closure, as `vectors.test.ts`'s rows do; once that closure is gone, a collection while
 * the error's stack is still unread makes Bun write the stack without the error's message.
 */
import { expect, it } from "vitest"

function each(rows: bigint[], check: (r: bigint, at: string) => void): void {
	for (const [i, r] of rows.entries()) check(r, `out[${i}]`)
}

function failedRow(): unknown {
	try {
		each([2n, 1n], (r, at) => {
			expect(r, at).toBe(2n)
		})
	} catch (e) {
		return e
	}
	throw new Error("the row did not fail")
}

it("out", async () => {
	const e = failedRow()
	await new Promise((resolve) => setTimeout(resolve, 0))
	const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun
	if (bun === undefined) throw new Error("this probe runs under Bun only")
	bun.gc(true)
	throw e
})
