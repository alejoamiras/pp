import { describe, expect, test } from "vitest"
import { ACCOUNTS } from "./fixtures/seed"
import { type Activity, changesOf, pendingDelta, pendingPrivate, pendingPublicNotes } from "./pending"
import type { AztecAddress } from "./stack-types"
import type { TxAction } from "./tx"

const AT = { label: 7n }
const FROM = ACCOUNTS.aztec
const OTHER = `0x${"2d".repeat(32)}` as AztecAddress

const activity = (action: TxAction): Activity => ({ action, from: FROM, amount: 5n, changes: changesOf(action, 5n, AT), stage: "wallet" })

describe("pending changes", () => {
	test.each([
		["transferPrivate", -5n, 0n, 0n, 0n],
		["ragequit", -5n, 0n, 0n, 0n],
		["exitPrivate", -5n, 0n, 0n, 0n],
		["unshield", -5n, 5n, 0n, 0n],
		["unshieldPublicNotes", 0n, 5n, -5n, 0n],
		["shield", 0n, -5n, 0n, 5n],
		["payRequest", 0n, -5n, 0n, 5n],
		["exitPublic", 0n, -5n, 0n, 0n],
	] as const)(
		"%s moves the private label by %d, the public balance by %d, the label's public notes by %d and a new public note by %d",
		(action, label, pub, note, born) => {
			const a = activity(action)
			expect([
				pendingDelta(a, FROM, AT),
				pendingDelta(a, FROM, "public"),
				pendingDelta(a, FROM, { publicNote: AT.label }),
				pendingDelta(a, FROM, "new-public-note"),
			]).toEqual([label, pub, note, born])
			// A shield's or a payment's note is never private: the private total moves only with a private label.
			expect([pendingPrivate(a, FROM), pendingPublicNotes(a, FROM)]).toEqual([label, note + born])
		},
	)

	test("another account's send, another label, or no send moves nothing", () => {
		const a = activity("unshield")
		expect(pendingDelta(a, OTHER, AT)).toBe(0n)
		expect(pendingPrivate(a, OTHER)).toBe(0n)
		expect(pendingDelta(a, FROM, { label: 8n })).toBe(0n)
		expect(pendingDelta(null, FROM, "public")).toBe(0n)
	})

	test("a balance read that landed after the send already carries its change, and a stopped send moves nothing", () => {
		const read: Activity = { ...activity("unshield"), read: ["balances"] }
		expect([pendingDelta(read, FROM, AT), pendingDelta(read, FROM, "public"), pendingPrivate(read, FROM)]).toEqual([0n, 5n, 0n])
		const notesRead: Activity = { ...activity("unshieldPublicNotes"), read: ["public-notes"] }
		expect([pendingDelta(notesRead, FROM, { publicNote: AT.label }), pendingDelta(notesRead, FROM, "public")]).toEqual([0n, 5n])
		const stopped: Activity = { ...activity("unshield"), stopped: true }
		expect([pendingDelta(stopped, FROM, AT), pendingDelta(stopped, FROM, "public")]).toEqual([0n, 0n])
	})
})
