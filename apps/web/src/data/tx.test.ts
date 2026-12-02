import { describe, expect, test } from "vitest"
import { ProviderError } from "./errors"
import { beforeHandoffOutcome, PUBLIC_STEP, REVERT_WAITS_FINALITY, revertVerdict, sentOutcome } from "./tx"

const HASH = `0x${"dd".repeat(32)}` as const

describe("an Aztec action's outcome", () => {
	test("a dropped send and a revert of an action with no code of its own, each with its hash (a later read may find it included), and the wallet's no each read as what they are", () => {
		expect([
			sentOutcome("shield", { txHash: HASH, status: "dropped" }),
			sentOutcome("shield", { txHash: HASH, status: "reverted", block: 9 }),
			sentOutcome("unshield", { txHash: HASH, status: "reverted", block: 9, reason: "x" }),
		]).toEqual([
			{ ok: false, code: "TX_DROPPED", txHash: HASH },
			{ ok: false, code: "TX_REVERTED", txHash: HASH },
			{ ok: false, code: "UNSHIELD_REVERTED", txHash: HASH, reason: "x" },
		])
		expect(beforeHandoffOutcome(new ProviderError(4001, "User rejected the request."))).toEqual({ ok: false, code: "WALLET_REJECTED" })
	})

	test("a reverted answer for a send with no public step reads as unconfirmed with its hash; a revert's finality wait is a public step's", () => {
		expect(sentOutcome("transferPrivate", { txHash: HASH, status: "reverted", block: 9, reason: "x" })).toEqual({
			ok: false,
			code: "TX_UNCONFIRMED",
			txHash: HASH,
		})
		expect([...REVERT_WAITS_FINALITY].filter((a) => !PUBLIC_STEP[a])).toEqual([])
	})

	test("a reverted send's receipt read again at finalized tip 40 releases it only from a block the node marks final, lands it read included, and keeps it otherwise", () => {
		expect([
			revertVerdict({ status: "reverted", block: 40, final: true }, 40),
			revertVerdict({ status: "reverted", block: 39, final: true }, 40),
			// A view that has not caught up: at or below the tip, but not marked final by the node.
			revertVerdict({ status: "reverted", block: 40, final: false }, 40),
			revertVerdict({ status: "reverted", block: 42, final: false }, 40),
			// Marked final by the node, in a block the page's last read of the tip has not reached: it waits for the tip.
			revertVerdict({ status: "reverted", block: 42, final: true }, 40),
			revertVerdict({ status: "success" }, 40),
			// Pending and dropped read alike: never included or reverted again, it holds until a reload.
			revertVerdict({ status: "pending" }, 40),
			revertVerdict(null, 40),
		]).toEqual(["release", "release", "keep", { wait: 42 }, { wait: 42 }, "land", "keep", "keep"])
	})
})
