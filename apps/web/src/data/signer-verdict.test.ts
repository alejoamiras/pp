import { describe, expect, test } from "vitest"
import { virtualTimer } from "../test-utils/timer"
import { BridgeFailure, codeOf } from "./errors"
import { SIGNER_DEADLINE_MS, signerCheck, watchRelay } from "./signer-verdict"
import { handled } from "../test-utils/handled"

/** A read whose every call waits for the test to settle it, in call order. */
function scripted() {
	const calls: { resolve(): void; reject(err: unknown): void }[] = []
	const read = () =>
		new Promise<void>((resolve, reject) => {
			calls.push({ resolve, reject })
		})
	return { calls, read }
}

const TIMED_OUT = new BridgeFailure("SIGNER_UNREACHABLE")

function rig() {
	const timer = virtualTimer()
	const s = scripted()
	const { run, watch, observer } = signerCheck(s.read, { timer, classify: codeOf, timedOut: () => TIMED_OUT })
	// Each change of the verdict, as a subscriber sees it; a notice of `checking` alone adds nothing.
	const seen: unknown[] = []
	watch.subscribe(() => {
		if (JSON.stringify(seen.length === 0 ? null : seen.at(-1)) !== JSON.stringify(watch.verdict())) seen.push(watch.verdict())
	})
	return { ...s, timer, run, watch, observer, seen }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe("the page's signer check", () => {
	// Fails if a class goes to the wrong verdict, or a failure of one attempt (the signing step's, the chain's) moves it.
	test.each([
		["SIGNER_UNTRUSTED", { kind: "untrusted", code: "SIGNER_UNTRUSTED" }],
		["SIGNER_UNPINNED", { kind: "unpinned", code: "SIGNER_UNPINNED" }],
		["SIGNER_UNREACHABLE", { kind: "unreachable", code: "SIGNER_UNREACHABLE" }],
		["SIGNER_CHECK_TIMED_OUT", { kind: "unreachable", code: "SIGNER_CHECK_TIMED_OUT" }],
	] as const)("a check failing with %s sets that class; one attempt's failures leave it as it was", async (code, verdict) => {
		const r = rig()
		const first = r.run()
		r.calls[0]?.reject(new BridgeFailure(code))
		await expect(first).rejects.toMatchObject({ code })
		expect(r.watch.verdict()).toEqual(verdict)
		for (const other of ["SIGNER_BUSY", "SIGNER_REFUSED", "SIGNER_CAP_REACHED", "RPC_FAILED", "DEPLOYMENT_MISMATCH"] as const) {
			const next = r.run()
			r.calls.at(-1)?.reject(new BridgeFailure(other))
			await expect(next).rejects.toMatchObject({ code: other })
			expect(r.watch.verdict(), other).toEqual(verdict)
		}
	})

	// Fails if anything but a passing check clears the verdict.
	test("only a passing check clears the verdict", async () => {
		const r = rig()
		const failed = r.run()
		r.calls[0]?.reject(new BridgeFailure("SIGNER_UNTRUSTED"))
		await failed.catch(() => {})
		const passed = r.run()
		r.calls[1]?.resolve()
		await passed
		expect(r.watch.verdict()).toBeNull()
		expect(r.seen).toEqual([{ kind: "untrusted", code: "SIGNER_UNTRUSTED" }, null])
	})

	// Fails if two callers' checks overlap: the timer, Check again, a preflight and a seal all share one that is out.
	test("a check while one is out shares it, and says it is checking until it settles", async () => {
		const r = rig()
		const a = r.watch.check()
		const b = r.run()
		expect([r.calls.length, r.watch.checking()]).toEqual([1, true])
		r.calls[0]?.resolve()
		await Promise.all([a, b])
		expect(r.watch.checking()).toBe(false)
		void r.run()
		expect(r.calls).toHaveLength(2)
	})

	// Fails if a check that never answers holds the page, or is not counted as unreachable.
	test("a check past its deadline fails as unreachable, and the next check starts afresh", async () => {
		const r = rig()
		const hung = handled(r.run())
		r.timer.advance(SIGNER_DEADLINE_MS - 1)
		await settle()
		expect(r.watch.checking()).toBe(true)
		r.timer.advance(1)
		await expect(hung).rejects.toBe(TIMED_OUT)
		expect([r.watch.verdict(), r.watch.checking()]).toEqual([{ kind: "unreachable", code: "SIGNER_UNREACHABLE" }, false])
		void r.run()
		expect(r.calls).toHaveLength(2)
	})

	// Fails if an answer that lands after its check was superseded writes the verdict: an old pass must not clear a newer
	// finding that the enclave is not trusted.
	test("a late pass of a check that timed out does not clear a newer check's verdict", async () => {
		const r = rig()
		const a = r.run()
		r.timer.advance(SIGNER_DEADLINE_MS)
		await a.catch(() => {})
		expect(r.watch.verdict()?.kind).toBe("unreachable")
		const b = r.run()
		r.calls[1]?.reject(new BridgeFailure("SIGNER_UNTRUSTED"))
		await b.catch(() => {})
		r.calls[0]?.resolve()
		await settle()
		expect(r.watch.verdict()).toEqual({ kind: "untrusted", code: "SIGNER_UNTRUSTED" })
	})

	// Fails if a failure the signer gave past the key read is lost, or is undone by the pass of a check that was already out
	// when it came; and if one attempt's failure observed there moves the verdict.
	test("a failure observed past the key read is the latest word, over a check already out", async () => {
		const r = rig()
		const out = r.run()
		const observe = r.observer()
		observe(new BridgeFailure("SIGNER_BUSY"))
		expect(r.watch.verdict()).toBeNull()
		observe(new BridgeFailure("SIGNER_UNREACHABLE"))
		expect(r.watch.verdict()?.kind).toBe("unreachable")
		r.calls[0]?.resolve()
		await out
		expect(r.watch.verdict()?.kind).toBe("unreachable")
		// A check started after it may clear it.
		const next = r.watch.check()
		r.calls[1]?.resolve()
		await next
		expect(r.watch.verdict()).toBeNull()
	})

	// Fails if a step's failure written late, once a newer answer is in, overwrites it: a check that settled after the step
	// started, or another step's failure written since.
	test("a failure past the key read writes nothing once a check settled, or another step's failure was written, since its step started", async () => {
		const r = rig()
		const stale = r.observer()
		const passed = r.run()
		r.calls[0]?.resolve()
		await passed
		stale(new BridgeFailure("SIGNER_UNREACHABLE"))
		expect(r.watch.verdict()).toBeNull()
		const [older, newer] = [r.observer(), r.observer()]
		newer(new BridgeFailure("SIGNER_UNPINNED"))
		older(new BridgeFailure("SIGNER_UNREACHABLE"))
		expect(r.seen).toEqual([{ kind: "unpinned", code: "SIGNER_UNPINNED" }])
	})

	// Fails if a check's failure that says nothing of the signer's standing counts as a newer answer, and drops a step's
	// failure that does.
	test("a check failing with one attempt's code since a step started leaves that step's failure to write", async () => {
		const r = rig()
		const observe = r.observer()
		const busy = r.run()
		r.calls[0]?.reject(new BridgeFailure("SIGNER_BUSY"))
		await busy.catch(() => {})
		observe(new BridgeFailure("SIGNER_UNREACHABLE"))
		expect(r.watch.verdict()).toEqual({ kind: "unreachable", code: "SIGNER_UNREACHABLE" })
	})

	// Fails if a check that settles after it was superseded counts as a newer answer, and drops a step's failure.
	test("a superseded check settling since a step started leaves that step's failure to write", async () => {
		const r = rig()
		const out = r.run()
		r.observer()(new BridgeFailure("SIGNER_UNPINNED"))
		const observe = r.observer()
		r.calls[0]?.resolve()
		await out
		observe(new BridgeFailure("SIGNER_UNREACHABLE"))
		expect(r.watch.verdict()).toEqual({ kind: "unreachable", code: "SIGNER_UNREACHABLE" })
	})

	// Fails if a read that throws before it returns a promise escapes as a throw, holds the deadline's timer, or a read that
	// starts a check of its own starts a second one beside it.
	test("a read that throws at once, or asks for a check itself, is still one check that settles", async () => {
		const clock = virtualTimer()
		const deadlines: AbortSignal[] = []
		const timer = {
			...clock,
			sleep: (ms: number, signal?: AbortSignal) => {
				if (signal !== undefined) deadlines.push(signal)
				return clock.sleep(ms, signal)
			},
		}
		let calls = 0
		let inner: Promise<void> | null = null
		const c = signerCheck(
			(): Promise<void> => {
				calls++
				inner = c.run()
				throw new BridgeFailure("SIGNER_UNPINNED")
			},
			{ timer, classify: codeOf, timedOut: () => TIMED_OUT },
		)
		const outer = c.run()
		await expect(outer).rejects.toMatchObject({ code: "SIGNER_UNPINNED" })
		expect([calls, inner === outer, c.watch.checking(), c.watch.verdict()?.kind]).toEqual([1, true, false, "unpinned"])
		expect(deadlines.map((d) => d.aborted)).toEqual([true])
	})

	// Fails if the page's watch misses the verdict of a check that loaded after the page read it, or forwards a second one.
	test("a relay reads clear until its watch is attached, then forwards that watch's verdict and checks", async () => {
		const relay = watchRelay()
		let notices = 0
		relay.watch.subscribe(() => notices++)
		await relay.watch.check()
		expect([relay.watch.verdict(), relay.watch.checking(), notices]).toEqual([null, false, 0])
		const r = rig()
		relay.attach(r.watch)
		relay.attach(rig().watch)
		const out = relay.watch.check()
		expect([relay.watch.checking(), r.calls.length]).toEqual([true, 1])
		r.calls[0]?.reject(new BridgeFailure("SIGNER_UNPINNED"))
		await out
		expect([relay.watch.verdict(), relay.watch.checking()]).toEqual([{ kind: "unpinned", code: "SIGNER_UNPINNED" }, false])
		expect(notices).toBeGreaterThanOrEqual(3)
	})
})
