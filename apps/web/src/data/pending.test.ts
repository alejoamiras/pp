import { describe, expect, test } from "vitest"
import { ACCOUNTS } from "./fixtures/seed"
import { type Activity, changesOf, pendingDelta, pendingPrivate } from "./pending"
import type { AztecAddress } from "./stack-types"
import type { TxAction } from "./tx"

const AT = { label: 7n }
const FROM = ACCOUNTS.aztec
const OTHER = `0x${"2d".repeat(32)}` as AztecAddress

const activity = (action: TxAction): Activity => ({ action, from: FROM, amount: 5n, changes: changesOf(5n, AT), stage: "wallet" })

describe("pending changes", () => {
	test.each([
		["transferPrivate", -5n],
		["ragequit", -5n],
		["exitPrivate", -5n],
	] as const)("%s moves the private label by %d", (action, label) => {
		const a = activity(action)
		expect([pendingDelta(a, FROM, AT), pendingPrivate(a, FROM)]).toEqual([label, label])
	})

	test("another account's send, another label, or no send moves nothing", () => {
		const a = activity("exitPrivate")
		expect(pendingDelta(a, OTHER, AT)).toBe(0n)
		expect(pendingPrivate(a, OTHER)).toBe(0n)
		expect(pendingDelta(a, FROM, { label: 8n })).toBe(0n)
		expect(pendingDelta(null, FROM, AT)).toBe(0n)
	})

	test("a balance read that landed after the send already carries its change, and a stopped send moves nothing", () => {
		const read: Activity = { ...activity("exitPrivate"), read: ["balances"] }
		expect([pendingDelta(read, FROM, AT), pendingPrivate(read, FROM)]).toEqual([0n, 0n])
		const stopped: Activity = { ...activity("exitPrivate"), stopped: true }
		expect(pendingDelta(stopped, FROM, AT)).toBe(0n)
	})
})
