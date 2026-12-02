import { describe, expect, test } from "vitest"
import { ProviderError } from "./errors"
import { beforeHandoffOutcome, PUBLIC_STEP, REVERT_WAITS_FINALITY, sentOutcome } from "./tx"

const HASH = `0x${"dd".repeat(32)}` as const

describe("an Aztec action's outcome", () => {
	test("a dropped send, a revert of an action with no code of its own, and the wallet's no each read as what they are", () => {
		expect([
			sentOutcome("shield", { txHash: HASH, status: "dropped" }),
			sentOutcome("shield", { txHash: HASH, status: "reverted", block: 9 }),
		]).toEqual([
			{ ok: false, code: "TX_DROPPED" },
			{ ok: false, code: "TX_REVERTED" },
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
})
