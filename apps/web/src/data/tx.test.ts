import { describe, expect, test } from "vitest"
import { ProviderError } from "./errors"
import { SPEND_WINDOW } from "@pp/label-paths"
import { beforeHandoffOutcome, DELIVERS, PUBLIC_STEP, pastDeadline, pastExpiry, REVERT_HOLDS, revertVerdict, sentOutcome } from "./tx"

const HASH = `0x${"dd".repeat(32)}` as const

describe("an Aztec action's outcome", () => {
	test("a dropped send and a revert of an action with no code of its own, each with its hash (a later read may find it included), and the wallet's no each read as what they are", () => {
		expect([
			sentOutcome("shield", { txHash: HASH, status: "dropped" }),
			sentOutcome("shield", { txHash: HASH, status: "reverted", block: 9 }),
			sentOutcome("unshield", { txHash: HASH, status: "reverted", block: 9, reason: "x" }),
			sentOutcome("exitPublic", { txHash: HASH, status: "reverted", block: 9 }),
		]).toEqual([
			{ ok: false, code: "TX_DROPPED", txHash: HASH },
			{ ok: false, code: "TX_REVERTED", txHash: HASH },
			{ ok: false, code: "UNSHIELD_REVERTED", txHash: HASH, reason: "x" },
			{ ok: false, code: "PUBLIC_WITHDRAW_REVERTED", txHash: HASH },
		])
		expect(beforeHandoffOutcome(new ProviderError(4001, "User rejected the request."))).toEqual({ ok: false, code: "WALLET_REJECTED" })
	})

	test("an unshield of public notes reverts under its own code, waits behind a reverted shield as an unshield does, and holds nothing itself", () => {
		expect(sentOutcome("unshieldPublicNotes", { txHash: HASH, status: "reverted", block: 9 })).toEqual({
			ok: false,
			code: "UNSHIELD_PUBLIC_NOTES_REVERTED",
			txHash: HASH,
		})
		expect([DELIVERS.has("unshieldPublicNotes"), REVERT_HOLDS.shield?.closes.unshieldPublicNotes]).toEqual([true, "WAIT_FINALITY"])
		// Its public step only credits, checking no root: a revert of it, or of a label's unshield, closes no unshield of public notes.
		expect([REVERT_HOLDS.unshieldPublicNotes, REVERT_HOLDS.unshield?.closes.unshieldPublicNotes]).toEqual([undefined, undefined])
	})

	test("a reverted answer for a send with no public step reads as unconfirmed with its hash; a revert's finality wait is a public step's", () => {
		expect(sentOutcome("transferPrivate", { txHash: HASH, status: "reverted", block: 9, reason: "x" })).toEqual({
			ok: false,
			code: "TX_UNCONFIRMED",
			txHash: HASH,
		})
		expect(Object.keys(REVERT_HOLDS).filter((a) => !PUBLIC_STEP[a as keyof typeof PUBLIC_STEP])).toEqual([])
	})

	test("a reverted send's receipt read again at finalized tip 40 releases it only from a block the node marks final, lands it read included, and keeps it otherwise; past its deadline, a revert or a drop releases", () => {
		const rows = [
			{ status: "reverted", block: 40, final: true },
			{ status: "reverted", block: 39, final: true },
			// A view that has not caught up: at or below the tip, but not marked final by the node.
			{ status: "reverted", block: 40, final: false },
			{ status: "reverted", block: 42, final: false },
			// Marked final by the node, in a block the page's last read of the tip has not reached: it waits for the tip.
			{ status: "reverted", block: 42, final: true },
			{ status: "success" },
			// Still listed by the node's pool: it can come back, past the deadline too.
			{ status: "pending" },
			{ status: "dropped" },
			null,
		] as const
		expect(rows.map((r) => revertVerdict(r, 40))).toEqual([
			"release",
			"release",
			"keep",
			{ wait: 42 },
			{ wait: 42 },
			"land",
			"keep",
			"keep",
			"keep",
		])
		expect(rows.map((r) => revertVerdict(r, 40, true))).toEqual([
			"release",
			"release",
			"release",
			"release",
			"release",
			"land",
			"keep",
			"release",
			"keep",
		])
	})

	test("a checked spend's deadline passes once the checkpointed tip is stamped more than its revert block's time, the spend window and one slot later", () => {
		const start = 1_000n
		expect(SPEND_WINDOW).toBe(600n)
		const bound = start + SPEND_WINDOW + 72n
		expect([
			pastDeadline(start, 72, bound),
			pastDeadline(start, 72, bound + 1n),
			pastDeadline(start, 0, start + SPEND_WINDOW + 1n),
		]).toEqual([false, true, true])
	})

	test("a transaction's own deadline passes once the checkpointed tip is stamped more than one slot after it", () => {
		expect([pastExpiry(5_000n, 72, 5_072n), pastExpiry(5_000n, 72, 5_073n)]).toEqual([false, true])
	})
})
