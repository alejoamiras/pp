import { describe, expect, test } from "vitest"
import type { AllowListCode } from "./errors"
import { labelView, listFailureView, NO_SPENDS } from "./labels"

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

	// Fails if a page whose build refuses Send and Unshield says either works, or opens once its label is in the list.
	test("on a page that offers neither Send nor Unshield, no state promises either, and an absent label offers no fresh read", () => {
		for (const state of ["ACTIVE", "ABSENT", "STALE_ROOT"] as const) {
			const [offered, refused] = [labelView(state), labelView(state, NO_SPENDS)]
			expect(refused.meaning, state).not.toMatch(/Send|Unshield|Check again/)
			expect([refused.text, refused.tone, refused.can, refused.reason], state).toEqual([
				offered.text,
				offered.tone,
				offered.can,
				offered.reason,
			])
			expect(refused.checkAgain, state).toBe(false)
		}
	})

	// Fails if a page that offers Send alone, where the wallet seals it, says Unshield works or opens once the label is in.
	test("on a page that offers Send alone, each state names Send alone", () => {
		const send = { send: true, unshield: false, exit: false }
		expect(labelView("ACTIVE", send).meaning).toBe("In the posted allow list: Send works.")
		expect(labelView("STALE_ROOT", send).meaning).toMatch(/ Send waits until the page reads the posted list\.$/)
		expect(labelView("ABSENT", send).meaning).toMatch(/ Send opens once it is in\. Check again later\.$/)
		expect(labelView("ABSENT", send).checkAgain).toBe(true)
		expect(listFailureView("LIST_NOT_POSTED", send).reason).toBe("Send waits for the next allow-list post")
	})

	// Fails if a page whose wallet seals the withdrawal but that refuses Unshield leaves the withdrawal unnamed, or names
	// Unshield, or, where the withdrawal is its only spend, offers no fresh read of the list that opens it.
	test("on a page that offers the withdrawal and not Unshield, each state names Withdraw to Ethereum", () => {
		const sealed = { send: true, unshield: false, exit: true }
		expect(labelView("ACTIVE", sealed).meaning).toBe("In the posted allow list: Send and Withdraw to Ethereum work.")
		expect(labelView("ABSENT", sealed).reason).toBe("Send and Withdraw to Ethereum open once the label is in the allow list")
		const exit = { send: false, unshield: false, exit: true }
		expect(labelView("ABSENT", exit).meaning).toMatch(/ Withdraw to Ethereum opens once it is in\. Check again later\.$/)
		expect(labelView("ABSENT", exit).checkAgain).toBe(true)
		expect([listFailureView("LIST_CANCELLED", exit).checkAgain, listFailureView("LIST_TIMEOUT", exit).retrying]).toEqual([true, true])
	})

	// Fails if a page that offers neither Send nor Unshield offers or advises a fresh read of a list that opens nothing.
	test("on such a page, no list failure offers Check again or tells the user to check again", () => {
		const codes = [
			"LIST_TIMEOUT",
			"LIST_MISMATCH",
			"LIST_OVERSIZED",
			"LIST_CANCELLED",
			"LIST_UNAVAILABLE",
			"LIST_RESETTING",
			"LIST_NOT_POSTED",
		] as const satisfies readonly AllowListCode[]
		for (const code of codes) {
			const v = listFailureView(code, NO_SPENDS)
			expect(v.checkAgain, code).toBe(false)
			expect(v.meaning, code).not.toMatch(/check again/i)
			expect([v.text, v.can], code).toEqual([listFailureView(code).text, listFailureView(code).can])
		}
	})

	test("each way a list can fail to be checked has its own words, none of them the stale root's", () => {
		const codes = ["LIST_TIMEOUT", "LIST_MISMATCH", "LIST_OVERSIZED", "LIST_CANCELLED", "LIST_UNAVAILABLE", "LIST_LOADING"] as const
		const views = codes.map((code) => listFailureView(code))
		const stale = labelView("STALE_ROOT")
		for (const key of ["text", "meaning"] as const) {
			const said = views.map((v) => v[key])
			expect(new Set(said).size).toBe(codes.length)
			expect(said).not.toContain(stale[key])
		}
		for (const v of views) expect(v.can).toEqual({ send: false, unshield: false, ragequit: true })
		// The background load tries every failed list again by itself but a stopped one, which only a Check again lifts.
		expect(views.map((v) => [v.checkAgain, v.retrying])).toEqual([
			[false, true],
			[false, true],
			[false, true],
			[true, false],
			[false, true],
			[false, false],
		])
	})
})
