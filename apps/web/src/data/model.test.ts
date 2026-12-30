import { describe, expect, test, vi } from "vitest"
import { withRoot } from "../test-utils/record"
import type { BridgeRecordView, PoolNoteView } from "./stack-types"
import { type BridgeMachine, bridgeReducer, initialBridge, type Notice } from "./bridge-machine"
import { messageOf, pageMessageOf } from "./errors"
import { BARE_PAGE, FIXTURE_PAGE } from "../test-utils/page"
import {
	allowListAge,
	batchSteps,
	bridgeView,
	chainAge,
	heldNotesLine,
	pickActions,
	pickBadge,
	poolNotesView,
	revertLeavesUnspent,
} from "./model"

const note = (commitment: bigint, value: bigint, status: PoolNoteView["status"]): PoolNoteView => ({
	commitment,
	label: commitment,
	value,
	asset: "0x0000000000000000000000000000000000000001",
	status,
})

describe("view models", () => {
	// Fails if a revert's stop calls its note unspent on another pick's revert, or with no hash to tie it to a pick: only
	// the pick holding the stop's own transaction, read open as reverted, shows its note unspent.
	test("a revert's stop calls its note unspent only while the pick of its own transaction reads open as reverted", () => {
		const own = `0x${"aa".repeat(32)}` as const
		const other = `0x${"bb".repeat(32)}` as const
		const record = (l1TxHash: `0x${string}`) =>
			({
				id: l1TxHash,
				nullifier: 1n,
				recipient: `0x${"1c".repeat(32)}` as BridgeRecordView["recipient"],
				amount: 5n,
				step: { error: "REVERTED" },
				l1TxHash,
			}) as const
		const open = (h: `0x${string}`) => ({ note: 1n, amount: 5n, state: "open", code: "REVERTED", record: record(h) }) as const
		const stop = (l1TxHash?: `0x${string}`) =>
			({ code: "REVERTED", during: "submitted", offer: "prove-again", ...(l1TxHash ? { l1TxHash } : {}) }) as const
		expect([
			revertLeavesUnspent([open(own)], stop(own)),
			revertLeavesUnspent([open(other)], stop(own)),
			revertLeavesUnspent([open(own)], stop()),
		]).toEqual([true, false, false])
	})

	// Fails if a pick whose note the pool shows neither unspent nor spent offers a send, or reads as unconfirmed: only
	// Check again reads it, and nothing is known of its note yet.
	test("a pick whose note is not known yet offers Check again only, under its own badge", () => {
		const pick = { note: 1n, amount: 5n, state: "unconfirmed", code: "NOTE_UNREAD" } as const
		expect([pickActions(pick), pickBadge(pick).text]).toEqual([["check"], "Not known yet"])
	})

	// Fails if a batch the journal stopped before its proofs shows its claim in progress once nothing is left to
	// claim: a pick claimed earlier waits on nothing.
	test("a batch stopped before its proofs beside a pick already claimed shows no step in progress", () => {
		const record = { id: "a", nullifier: 1n, recipient: `0x${"1c".repeat(32)}`, amount: 5n, step: "claimed" } as const
		const m: BridgeMachine = {
			...initialBridge,
			batch: {
				picks: [
					{ note: 1n, amount: 5n, state: "claimed", record },
					{ note: 2n, amount: 5n, state: "unconfirmed", code: "UNCERTAIN" },
					{ note: 3n, amount: 5n, state: "open" },
				],
				recipient: record.recipient,
				proved: 0,
				of: 2,
				l1TxHash: null,
				running: false,
			},
		} as unknown as BridgeMachine
		expect(batchSteps(m).map((s) => s.status)).toEqual(["todo", "todo", "todo"])
	})

	test("ages come from the chain clock, never Date.now()", async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(0)
		const clock = { aztecNow: vi.fn(async () => 1_000_240n), l1Now: vi.fn(async () => 9n) }
		const record = withRoot({
			sequence: 128n,
			poolRoot: 1n,
			birthRoot: 0n,
			l1Block: 7n,
			rootTime: 1_000_000n,
			poolSize: 1n,
			birthSize: 0n,
		})
		expect(await allowListAge(clock, record)).toEqual({ seconds: 240n, text: "4 min ago (chain time)" })
		expect(clock.aztecNow).toHaveBeenCalledOnce()
		expect(now).not.toHaveBeenCalled()
		expect([chainAge(10n, 9n).text, chainAge(0n, 59n).text, chainAge(0n, 7_200n).text]).toEqual([
			"just now (chain time)",
			"59 s ago (chain time)",
			"2 h ago (chain time)",
		])
	})

	test("pool notes: terminal ones hidden, zero-value ones counted, only approved ones bridge", () => {
		const view = poolNotesView([
			note(1n, 100n, "approved"),
			note(2n, 25n, "pending"),
			note(3n, 0n, "approved"),
			note(4n, 9n, "revoked"),
			note(5n, 9n, "exiting"),
			note(6n, 9n, "spent"),
			note(7n, 9n, "exited"),
			note(8n, 9n, "inactive"),
		])
		expect(view.emptyCount).toBe(1)
		expect(view.rows.map((r) => [r.note.commitment, r.text, r.blocked === undefined])).toEqual([
			[1n, "Approved", true],
			[2n, "Not approved yet", false],
			[4n, "Approval withdrawn", false],
			[5n, "Leaving the pool", false],
			[8n, "Unknown", false],
		])
	})

	// Fails if the line under a signer verdict says of every bridged note what holds only of those whose claim is known
	// not to be out.
	test("a held batch's line says a note stays unclaimed only of those waiting for Aztec or ready to claim", () => {
		const bridged = (note: bigint, claim: "waiting" | "ready" | "pending" | "unread") =>
			({ note, amount: 1n, state: "bridged", claim }) as const
		const STAYS =
			"Its notes waiting for Aztec or ready to claim stay unclaimed, and can be picked up again from your bridge-keys signature and the chain."
		expect(heldNotesLine([bridged(1n, "pending"), bridged(2n, "ready")], false)).toBe(STAYS)
		expect(heldNotesLine([bridged(1n, "pending")], false)).toBe("")
		expect(heldNotesLine([bridged(1n, "unread")], false)).toBe("Check again only reads, and sends nothing.")
	})

	// Fails if a stop after the handoff marks Submitted done while no transaction of it is known.
	test("a stop after the handoff marks Submitted done only once a transaction of it is known", () => {
		const marks = (m: BridgeMachine) => bridgeView(m, FIXTURE_PAGE).steps.map((s) => s.status)
		const handedOff: BridgeMachine = { ...initialBridge, step: "submitted", phase: "waiting" }
		const stop = { type: "failed", failure: { code: "RPC_FAILED", during: "submitted", offer: "check" } } as const
		expect(marks(bridgeReducer(handedOff, stop))).toEqual(["done", "failed", "todo", "todo", "todo", "todo"])
		const sent: BridgeMachine = { ...handedOff, l1TxHash: `0x${"ab".repeat(32)}` }
		expect(marks(bridgeReducer(sent, stop))).toEqual(["done", "done", "failed", "todo", "todo", "todo"])
	})

	test("the step bar marks the steps before the current one done, a failure marks the step it stopped, and notices keep their words", () => {
		const marks = (m: BridgeMachine) => bridgeView(m, FIXTURE_PAGE).steps.map((s) => s.status)
		const mined: BridgeMachine = { ...initialBridge, step: "mined", phase: "waiting" }
		expect([marks(mined), bridgeView(mined, FIXTURE_PAGE).message, bridgeView(mined, FIXTURE_PAGE).offer]).toEqual([
			["done", "done", "done", "current", "todo", "todo"],
			null,
			null,
		])
		const failed = bridgeReducer(mined, { type: "failed", failure: { code: "NOT_CLAIMABLE", during: "mined", offer: "none" } })
		const view = bridgeView(failed, FIXTURE_PAGE)
		expect([marks(failed), view.message, view.offer]).toEqual([
			["done", "done", "done", "failed", "todo", "todo"],
			messageOf("NOT_CLAIMABLE"),
			"none",
		])
		// A send that may not have gone out leaves Submitted itself unconfirmed, whatever step its record reached.
		const unsure = bridgeReducer(mined, { type: "failed", failure: { code: "UNCERTAIN", during: "submitted", offer: "send-again" } })
		expect(marks(unsure)).toEqual(["done", "failed", "todo", "todo", "todo", "todo"])
		const notices: Notice[] = [{ kind: "refused", code: "NOT_CLAIMABLE" }, { kind: "claim-declined" }]
		expect(bridgeView({ ...initialBridge, notices }, FIXTURE_PAGE).log).toEqual([
			messageOf("NOT_CLAIMABLE"),
			"The wallet declined the claim. Claim again when you are ready.",
		])
		// A refusal whose sentence depends on the page names only what the page offers.
		const waiting: Notice[] = [{ kind: "refused", code: "WAIT_FINALITY" }]
		for (const page of [FIXTURE_PAGE, BARE_PAGE])
			expect(bridgeView({ ...initialBridge, notices: waiting }, page).log).toEqual([pageMessageOf("WAIT_FINALITY", page)])
		expect(pageMessageOf("WAIT_FINALITY", BARE_PAGE)).not.toBe(pageMessageOf("WAIT_FINALITY", FIXTURE_PAGE))
	})
})
