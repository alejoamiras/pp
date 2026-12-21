import { describe, expect, test } from "vitest"
import { type BatchPick, type BridgeMachine, bridgeReducer, initialBridge, type Offer, offerFor, type PlainStep } from "./bridge-machine"
import { UI_CODES, type UiCode } from "./errors"
import type { Attempt } from "./ports"
import { type Screen, type ScreenAction, screenMode } from "./screen"
import type { SignerVerdict } from "./signer-verdict"
import type { BridgeRecordView } from "./stack-types"

const DURINGS = ["preparing", "prepared", "submitted", "mined", "claiming"] as const satisfies readonly PlainStep[]
const SUBJECTS = { main: { main: true }, note: {} } as const

/** Each offer's buttons on a frozen screen; the switch sits beside a failure only once the form is gone. */
const FROZEN_ACTIONS: Record<Offer, (during: PlainStep) => readonly ScreenAction[]> = {
	"send-again": () => ["check", "send-again"],
	"prove-again": () => ["prove-again"],
	"prepare-again": () => ["start-again"],
	"switch-chain": (during) => (during === "preparing" ? ["try-again"] : ["switch-chain", "try-again"]),
	"switch-account": () => ["try-again"],
	claim: () => ["claim"],
	check: () => ["check"],
	none: () => [],
}

/** The offers a main-form failure before the handoff answers by picking again. */
const PICKS_AGAIN: ReadonlySet<Offer> = new Set(["prove-again", "prepare-again", "switch-chain", "switch-account"])

const LIVE: Screen = { mode: "live", actions: ["submit"] }

const UNTRUSTED: SignerVerdict = { kind: "untrusted", code: "SIGNER_UNTRUSTED" }
const UNREACHABLE: SignerVerdict = { kind: "unreachable", code: "SIGNER_UNREACHABLE" }

/** What a screen keeps while a signer verdict stands: reading, Start again and the network switch, none of which sends. */
const KEPT: ReadonlySet<ScreenAction> = new Set(["check", "start-again", "switch-chain"])
const kept = (s: Screen): Screen => ({ ...s, actions: s.actions.filter((a) => KEPT.has(a)) })

/** Every row starts with no attempt, so a `prepare-again` stop while preparing is a recipient check that failed before Submit. */
function expected(code: UiCode, during: PlainStep, subject: keyof typeof SUBJECTS): Screen {
	const offer = offerFor(code, during)
	const check = offer === "prepare-again"
	const picksAgain = subject === "main" && (during === "preparing" || during === "prepared") && PICKS_AGAIN.has(offer)
	if (picksAgain || (check && during === "preparing")) return check ? { mode: "live", actions: ["start-again", "submit"] } : LIVE
	return { mode: "frozen", view: during === "preparing" ? "failure" : "flight", actions: FROZEN_ACTIONS[offer](during) }
}

const failed = (code: UiCode, during: PlainStep): BridgeMachine => ({
	...initialBridge,
	step: { error: code },
	phase: "failed",
	failure: { code, during, offer: offerFor(code, during) },
})

describe("screenMode", () => {
	test("every failure code, in every step it can stop, on either form, maps to one mode and the actions its offer allows", () => {
		const rows = UI_CODES.flatMap((code) =>
			DURINGS.flatMap((during) =>
				(Object.keys(SUBJECTS) as (keyof typeof SUBJECTS)[]).map((subject) => ({
					code,
					during,
					subject,
					offer: offerFor(code, during),
				})),
			),
		)
		expect(rows.length).toBe(UI_CODES.length * DURINGS.length * 2)
		const actual = rows.map((r) => ({ ...r, screen: screenMode(failed(r.code, r.during), SUBJECTS[r.subject], false, null) }))
		expect(actual).toEqual(rows.map((r) => ({ ...r, screen: expected(r.code, r.during, r.subject) })))
	})

	// Fails if any stop, on either form, offers a send or a claim the signer check before it would refuse, or drops a read.
	test("while a signer verdict stands, every stop keeps only what sends nothing, in the same mode", () => {
		const rows = UI_CODES.flatMap((code) =>
			DURINGS.flatMap((during) => (Object.keys(SUBJECTS) as (keyof typeof SUBJECTS)[]).map((subject) => ({ code, during, subject }))),
		)
		const actual = rows.map((r) => ({ ...r, screen: screenMode(failed(r.code, r.during), SUBJECTS[r.subject], false, UNTRUSTED) }))
		expect(actual).toEqual(rows.map((r) => ({ ...r, screen: kept(expected(r.code, r.during, r.subject)) })))
	})

	const attempt = { note: 1n, amount: 1n } as Attempt
	const record = { id: "r" } as BridgeRecordView
	const pick = (over: Partial<BatchPick>): BatchPick => ({ note: 1n, amount: 1n, state: "bridged", ...over })
	const batch = (picks: BatchPick[], running = false): BridgeMachine => ({
		...initialBridge,
		batch: { picks, recipient: "0x1" as never, proved: 0, of: picks.length, l1TxHash: null, running },
	})
	const readyPick = pick({ claim: "ready", record: { ...record, recipient: "0x1" as never } })

	test("a per-note stop that checks again is frozen once Submit made an attempt", () => {
		expect(screenMode({ ...failed("CONTEXT_CHANGED", "preparing"), attempt }, SUBJECTS.note, false, null)).toEqual({
			mode: "frozen",
			view: "failure",
			actions: ["start-again"],
		})
	})

	test.each([
		["a form before Submit", initialBridge, false, LIVE],
		["the recipient check", { ...initialBridge, phase: "preflight" }, false, LIVE],
		["a form ready to send", { ...initialBridge, phase: "ready" }, false, LIVE],
		[
			"a Submit refused before any hold, as for a changed wallet",
			bridgeReducer({ ...initialBridge, phase: "ready" }, { type: "refused", code: "CONTEXT_CHANGED" }),
			false,
			LIVE,
		],
		[
			"a frozen resend refused for a changed wallet",
			bridgeReducer(failed("UNCERTAIN", "preparing"), { type: "refused", code: "CONTEXT_CHANGED", drift: { account: null } }),
			false,
			{ mode: "frozen", view: "failure", actions: ["check", "send-again"] },
		],
		["Submit picking its notes", { ...initialBridge, phase: "ready" }, true, { mode: "frozen", view: "picking", actions: [] }],
		["proving", { ...initialBridge, phase: "proving", attempt }, false, { mode: "frozen", view: "proving", actions: [] }],
		[
			"at the wallet",
			{ ...initialBridge, step: "submitted", phase: "waiting", attempt },
			false,
			{ mode: "frozen", view: "flight", actions: [] },
		],
		[
			"ready to claim",
			{ ...initialBridge, step: "claimable", phase: "ready", record },
			false,
			{ mode: "frozen", view: "flight", actions: ["claim"] },
		],
		[
			"claiming",
			{ ...initialBridge, step: "claiming", phase: "sending", record },
			false,
			{ mode: "frozen", view: "flight", actions: [] },
		],
		["a batch running", batch([pick({ state: "picked" })], true), false, { mode: "frozen", view: "batch", actions: [] }],
		[
			"a batch with a note to claim and one unsent",
			batch([readyPick, pick({ note: 2n, state: "open" })]),
			false,
			{ mode: "frozen", view: "batch", actions: ["claim", "send-rest"] },
		],
		[
			"a batch with an unconfirmed note",
			batch([pick({ state: "unconfirmed", code: "UNCERTAIN" })]),
			false,
			{ mode: "frozen", view: "batch", actions: ["check", "retry"] },
		],
		[
			"a batch whose claim is out, beside an unsent and an unconfirmed note",
			batch([
				pick({ claim: "sending" }),
				pick({ note: 2n, state: "open" }),
				pick({ note: 3n, state: "unconfirmed", code: "UNCERTAIN" }),
			]),
			false,
			{ mode: "frozen", view: "batch", actions: ["check"] },
		],
	] as const)("%s", (_name, m, picking, screen) => {
		expect(screenMode(m as BridgeMachine, SUBJECTS.main, picking, null)).toEqual(screen)
	})

	// Fails if a batch offers a send or a claim through a signer the page's last check refused, even one ready beside the
	// stop, if it drops a note's Check again, or if a pass does not give back the stop's own offer.
	test.each([
		[
			"a batch whose claim the signer stopped",
			{ ...batch([readyPick]), failure: { code: "SIGNER_UNTRUSTED", during: "claiming", offer: "claim" } },
			UNTRUSTED,
			[],
			["claim"],
		],
		[
			"a batch the signer stopped before its spend, beside an unconfirmed note",
			{
				...batch([pick({ state: "open", code: "SIGNER_UNTRUSTED" }), pick({ note: 2n, state: "unconfirmed", code: "UNCERTAIN" })]),
				failure: { code: "SIGNER_UNTRUSTED", during: "prepared", offer: "prove-again" },
			},
			UNTRUSTED,
			["check"],
			["send-rest", "check", "retry"],
		],
		[
			"a batch the signer stopped before its spend, beside a note ready to claim",
			{
				...batch([readyPick, pick({ note: 2n, state: "open", code: "SIGNER_UNTRUSTED" })]),
				failure: { code: "SIGNER_UNTRUSTED", during: "prepared", offer: "prove-again" },
			},
			UNTRUSTED,
			[],
			["claim", "send-rest"],
		],
		[
			"a batch stopped before its spend by a signer that did not answer",
			{
				...batch([pick({ state: "open", code: "SIGNER_UNREACHABLE" })]),
				failure: { code: "SIGNER_UNREACHABLE", during: "prepared", offer: "prove-again" },
			},
			UNREACHABLE,
			[],
			["send-rest"],
		],
		[
			"a bridge ready to claim, with no stop of its own",
			{ ...initialBridge, step: "claimable", phase: "ready", record },
			UNREACHABLE,
			[],
			["claim"],
		],
	] as const)("%s: what it offers while the verdict stands, and once a check passes", (_name, m, verdict, during, after) => {
		expect(screenMode(m as BridgeMachine, SUBJECTS.main, false, verdict).actions).toEqual(during)
		expect(screenMode(m as BridgeMachine, SUBJECTS.main, false, null).actions).toEqual(after)
	})
})
