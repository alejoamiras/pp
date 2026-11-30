import { describe, expect, test } from "vitest"
import { ACCOUNTS } from "./fixtures/seed"
import { type Activity, changesOf, pendingDelta, pendingPrivate } from "./pending"
import type { AztecAddress } from "./stack-types"
import type { TxAction } from "./tx"

const AT = { label: 7n, origin: 0 as const }
const FROM = ACCOUNTS.aztec
const OTHER = `0x${"2d".repeat(32)}` as AztecAddress

const activity = (action: TxAction): Activity => ({ action, from: FROM, amount: 5n, changes: changesOf(action, 5n, AT), stage: "wallet" })

describe("pending changes", () => {
	test.each([
		["transferPrivate", -5n, 0n, 0n],
		["ragequit", -5n, 0n, 0n],
		["exitPrivate", -5n, 0n, 0n],
		["unshield", -5n, 5n, 0n],
		["shield", 0n, -5n, 5n],
		["exitPublic", 0n, -5n, 0n],
	] as const)("%s moves the label by %d, the public balance by %d and a new label by %d", (action, label, pub, born) => {
		const a = activity(action)
		expect([pendingDelta(a, FROM, AT), pendingDelta(a, FROM, "public"), pendingDelta(a, FROM, "new-label")]).toEqual([label, pub, born])
		expect(pendingPrivate(a, FROM)).toBe(label + born)
	})

	test("another account's send, another label, or no send moves nothing", () => {
		const a = activity("unshield")
		expect(pendingDelta(a, OTHER, AT)).toBe(0n)
		expect(pendingPrivate(a, OTHER)).toBe(0n)
		expect(pendingDelta(a, FROM, { label: 8n, origin: 0 })).toBe(0n)
		expect(pendingDelta(a, FROM, { label: 7n, origin: 1 })).toBe(0n)
		expect(pendingDelta(null, FROM, "public")).toBe(0n)
	})

	test("a balance read that landed after the send already carries its change, and a stopped send moves nothing", () => {
		const read: Activity = { ...activity("unshield"), read: ["balances"] }
		expect([pendingDelta(read, FROM, AT), pendingDelta(read, FROM, "public"), pendingPrivate(read, FROM)]).toEqual([0n, 5n, 0n])
		const stopped: Activity = { ...activity("unshield"), stopped: true }
		expect([pendingDelta(stopped, FROM, AT), pendingDelta(stopped, FROM, "public")]).toEqual([0n, 0n])
	})
})
