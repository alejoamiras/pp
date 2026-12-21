import { describe, expect, test } from "vitest"
import { type BatchPick, type BridgeMachine, bridgeReducer, initialBridge, type Offer, offerFor, type PlainStep } from "./bridge-machine"
import { UI_CODES, type UiCode } from "./errors"
import type { Attempt } from "./ports"
import { type Screen, type ScreenAction, screenMode } from "./screen"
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
		const actual = rows.map((r) => ({ ...r, screen: screenMode(failed(r.code, r.during), SUBJECTS[r.subject], false) }))
		expect(actual).toEqual(rows.map((r) => ({ ...r, screen: expected(r.code, r.during, r.subject) })))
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
		expect(screenMode({ ...failed("CONTEXT_CHANGED", "preparing"), attempt }, SUBJECTS.note, false)).toEqual({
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
			// A claim the page says not to try again offers none, though its notes stay ready.
			"a batch whose claim stopped where no retry mends it",
			{ ...batch([readyPick]), failure: { code: "SIGNER_UNTRUSTED", during: "claiming", offer: "none" } },
			false,
			{ mode: "frozen", view: "batch", actions: [] },
		],
		[
			// A batch stopped before its spend where the page says not to try again offers no send of its notes.
			"a batch stopped before its spend where no retry mends it",
			{
				...batch([pick({ state: "open", code: "SIGNER_UNTRUSTED" }), pick({ note: 2n, state: "unconfirmed", code: "UNCERTAIN" })]),
				failure: { code: "SIGNER_UNTRUSTED", during: "prepared", offer: "none" },
			},
			false,
			{ mode: "frozen", view: "batch", actions: ["check"] },
		],
		[
			// The claim goes through the same enclave signer, so a note ready beside the stop is not offered either.
			"a batch stopped before its spend where no retry mends it, beside a note ready to claim",
			{
				...batch([readyPick, pick({ note: 2n, state: "open", code: "SIGNER_UNTRUSTED" })]),
				failure: { code: "SIGNER_UNTRUSTED", during: "prepared", offer: "none" },
			},
			false,
			{ mode: "frozen", view: "batch", actions: [] },
		],
		[
			"a batch stopped before its spend where a retry can work",
			{
				...batch([pick({ state: "open", code: "SIGNER_UNREACHABLE" })]),
				failure: { code: "SIGNER_UNREACHABLE", during: "prepared", offer: "prove-again" },
			},
			false,
			{ mode: "frozen", view: "batch", actions: ["send-rest"] },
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
		expect(screenMode(m as BridgeMachine, SUBJECTS.main, picking)).toEqual(screen)
	})
})
