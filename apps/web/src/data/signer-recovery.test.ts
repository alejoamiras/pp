import { describe, expect, test } from "vitest"
import { virtualTimer } from "../test-utils/timer"
import { BridgeFailure, codeOf, type UiCode } from "./errors"
import { RECOVERY_STEPS_MS, signerRecovery } from "./signer-recovery"
import { signerCheck } from "./signer-verdict"

/** A macrotask turn: every microtask a check chains runs before it. */
const settle = () => new Promise((r) => setTimeout(r, 0))

/** The page's check over a signer that fails with `state.code`, or passes when it is `null`; each check's time is kept. */
function rig(first: UiCode | null) {
	const timer = virtualTimer()
	const state = { code: first, at: [] as number[] }
	const read = async () => {
		state.at.push(timer.now())
		if (state.code !== null) throw new BridgeFailure(state.code)
	}
	const { watch } = signerCheck(read, { timer, classify: codeOf, timedOut: () => new BridgeFailure("SIGNER_UNREACHABLE") })
	const recovery = signerRecovery(watch, timer)
	/** Moves the clock `ms` in steps of `by` (a check's time is read to that step), letting each check settle. */
	const pass = async (ms: number, by = 1_000) => {
		for (let t = 0; t < ms; t += by) {
			timer.advance(by)
			await settle()
		}
	}
	return { timer, state, watch, recovery, pass }
}

/** A verdict set as the page's first check finds it. */
async function found(code: UiCode, active = true) {
	const r = rig(code)
	r.recovery.setActive(active)
	await r.watch.check()
	r.state.at = []
	return r
}

describe("recovery from a signer verdict", () => {
	// Fails if a transient verdict is re-checked sooner or later than 30 s, 1 min, 2 min, then every 5 min.
	test("an unreachable signer is checked again at 30 s, 1 min and 2 min, then every 5 min", async () => {
		const r = await found("SIGNER_UNREACHABLE")
		await r.pass(30_000 + 60_000 + 120_000 + 300_000 + 300_000)
		expect(r.state.at).toEqual([30_000, 90_000, 210_000, 510_000, 810_000])
		expect(RECOVERY_STEPS_MS).toEqual([30_000, 60_000, 120_000, 300_000])
	})

	// Fails if the page re-checks a signer the pin refused on its own: only Check again does.
	test.each(["SIGNER_UNTRUSTED", "SIGNER_UNPINNED"] as const)("a %s verdict is never checked again by itself", async (code) => {
		const r = await found(code)
		await r.pass(3_600_000, 60_000)
		expect(r.state.at).toEqual([])
		await r.watch.check()
		expect(r.state.at).toHaveLength(1)
	})

	// Fails if a pass from any caller leaves the verdict or the timer running.
	test("a pass, from the timer or from Check again, clears the verdict and stops the timer", async () => {
		const r = await found("SIGNER_UNREACHABLE")
		r.state.code = null
		await r.pass(30_000)
		expect([r.watch.verdict(), r.state.at]).toEqual([null, [30_000]])
		await r.pass(1_200_000, 60_000)
		expect(r.state.at).toEqual([30_000])

		const manual = await found("SIGNER_UNREACHABLE")
		await manual.pass(10_000)
		manual.state.code = null
		await manual.watch.check()
		await manual.pass(1_200_000, 60_000)
		expect([manual.watch.verdict(), manual.state.at]).toEqual([null, [10_000]])
	})

	// Fails if a new transient verdict after a pass does not start the backoff over.
	test("a new unreachable verdict after a pass starts again at 30 s", async () => {
		const r = await found("SIGNER_UNREACHABLE")
		await r.pass(30_000 + 60_000)
		r.state.code = null
		await r.watch.check()
		r.state.code = "SIGNER_UNREACHABLE"
		await r.watch.check()
		r.state.at = []
		await r.pass(30_000)
		expect(r.state.at).toEqual([90_000 + 30_000])
	})

	// Fails if the page checks while hidden or signed out, or forgets its step when it comes back.
	test("while inactive nothing is checked, and once active again the schedule picks up at its step", async () => {
		const r = await found("SIGNER_UNREACHABLE")
		await r.pass(30_000)
		expect(r.state.at).toEqual([30_000])
		r.recovery.setActive(false)
		await r.pass(1_200_000, 60_000)
		expect(r.state.at).toEqual([30_000])
		r.recovery.setActive(true)
		await r.pass(60_000)
		expect(r.state.at).toEqual([30_000, 1_290_000])
		r.recovery.stop()
		await r.pass(1_200_000, 60_000)
		expect(r.state.at).toHaveLength(2)
	})

	// Fails if repeated activations, verdict notices or a Check again during a wait start a second timer.
	test("one timer at most: activations, notices and Check again during a wait start no second one", async () => {
		const r = await found("SIGNER_UNREACHABLE")
		r.recovery.setActive(true)
		r.recovery.setActive(true)
		await r.pass(10_000)
		await r.watch.check()
		await r.watch.check()
		r.state.at = []
		await r.pass(20_000)
		expect(r.state.at).toEqual([30_000])
	})
})
