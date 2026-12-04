import { expect, test } from "vitest"
import type { AztecAddress } from "../../data/stack-types"
import { shortHex } from "../../ui"
import { expiredText } from "./Pending"

const HASH = `0x${"ab".repeat(32)}` as const
const TO = `0x${"cd".repeat(32)}` as AztecAddress

test("an expiry notice names its one transaction and its recipient, and a payment request by no amount", () => {
	const send = { txHash: HASH, from: TO, action: "transferPrivate", amount: 5n, recipient: TO } as const
	expect(expiredText(send, "5 USDC")).toBe(
		`Your send of 5 USDC to ${shortHex(TO)}, transaction ${shortHex(HASH)}, was not included before its deadline, so it can no longer land and moved nothing. This covers that transaction only: check your balances before you send it again.`,
	)
	expect(expiredText({ txHash: HASH, from: TO, action: "openRequest", amount: 0n }, "0 USDC")).toMatch(
		new RegExp(`^Your payment request, transaction ${shortHex(HASH)}, was not included`),
	)
})
