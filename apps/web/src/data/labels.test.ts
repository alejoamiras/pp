import { describe, expect, test } from "vitest"
import { labelView, listFailureView } from "./labels"

describe("label states", () => {
	test.each([
		["ACTIVE", "Enabled", "ok", true],
		["ABSENT", "Not enabled yet", "wait", false],
		["STALE_ROOT", "List out of date", "wait", false],
	] as const)("%s reads %s; ragequit always open", (state, text, tone, spends) => {
		const v = labelView(state)
		expect([v.text, v.tone]).toEqual([text, tone])
		expect(v.can).toEqual({ send: spends, unshield: spends, ragequit: true })
		expect(v.reason === "").toBe(spends)
	})

	test("ABSENT is the server's claim: it never reads as a removal, and it offers a fresh read", () => {
		const v = labelView("ABSENT")
		expect(`${v.text} ${v.meaning} ${v.reason}`).not.toMatch(/revoked|removed/i)
		// An absence is the server's claim, so it never advises a public exit.
		expect(`${v.text} ${v.meaning} ${v.reason}`).not.toMatch(/leave|ragequit|ethereum|exit/i)
		expect(v.tone).not.toBe("bad")
		expect(v.checkAgain).toBe(true)
	})

	test("each way a list can fail to be checked has its own words, none of them the stale root's", () => {
		const codes = ["LIST_TIMEOUT", "LIST_MISMATCH", "LIST_OVERSIZED", "LIST_CANCELLED", "LIST_UNAVAILABLE"] as const
		const views = codes.map(listFailureView)
		const stale = labelView("STALE_ROOT")
		for (const key of ["text", "meaning"] as const) {
			const said = views.map((v) => v[key])
			expect(new Set(said).size).toBe(codes.length)
			expect(said).not.toContain(stale[key])
		}
		for (const v of views) expect(v.can).toEqual({ send: false, unshield: false, ragequit: true })
		// Only a list a refresh reads again offers no manual Check again.
		expect(views.map((v) => v.checkAgain)).toEqual([true, true, true, true, false])
	})
})
