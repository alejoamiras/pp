import { expect, test } from "vitest"
import type { AztecAddress } from "../../data/stack-types"
import { shortHex } from "../../ui"
import { expiredText, noticeText } from "./Pending"

const HASH = `0x${"ab".repeat(32)}` as const
const TO = `0x${"cd".repeat(32)}` as AztecAddress
const ME = `0x${"ef".repeat(32)}` as AztecAddress

test("an expiry notice names its one transaction and its recipient, a spend its unspent notes, and a payment request by no amount", () => {
	const send = { txHash: HASH, from: TO, action: "transferPrivate", amount: 5n, recipient: TO } as const
	expect(expiredText(send, "5 USDC")).toBe(
		`Your send of 5 USDC to ${shortHex(TO)}, transaction ${shortHex(HASH)}, was not included before its deadline, so it can no longer land and moved nothing. This attempt did not spend its input notes. This covers that transaction only: check your balances before you send it again.`,
	)
	const request = expiredText({ txHash: HASH, from: TO, action: "openRequest", amount: 0n }, "0 USDC")
	expect(request).toMatch(new RegExp(`^Your payment request, transaction ${shortHex(HASH)}, was not included`))
	expect(request).not.toContain("input notes")
})

test.each([
	{
		action: "payRequest",
		says: "Your payment of 5 USDC read as reverted",
		next: "Nothing needs paying again: it left your public balance, and the recipient finds it under Public notes.",
	},
	{
		action: "exitPublic",
		says: "Your withdrawal of 5 USDC read as reverted",
		next: "collect it on Ethereum from Exits once its epoch is proven.",
	},
	{
		action: "exitPrivate",
		says: "Your withdrawal of 5 USDC read as reverted",
		next: "collect it on Ethereum from Exits once its epoch is proven.",
	},
	{ action: "unshield", says: "Your unshield of 5 USDC read as reverted", next: "the amount went to your public balance." },
	{ action: "shield", says: "Your shield of 5 USDC read as reverted", next: "the recipient sees it under Public notes." },
] as const)("the notice of a $action that landed after it read reverted says where the amount went", ({ action, says, next }) => {
	const text = noticeText({ txHash: HASH, from: ME, action, amount: 5n, recipient: TO, read: true }, "5 USDC")
	expect(text.startsWith(says)).toBe(true)
	expect(text.endsWith(next)).toBe(true)
})
