import { expect, it } from "vitest"
import type { LogCount } from "../watch"
import { type BirthCounts, birthChecks } from "./births"

const n = (count: bigint): LogCount => ({ kind: "counted", count })
const lost: LogCount = { kind: "indeterminate", reason: "block 3 is gone" }
const counts = (shields: LogCount, payments: LogCount): BirthCounts => ({ shields, payments })
const all = counts(n(2n), n(1n))
const first = counts(n(1n), n(0n))
const reads = {
	firstShield: first,
	beforeSecond: first,
	beforePayment: counts(n(2n), n(0n)),
	payment: all,
	tip: all,
	otherContract: counts(n(0n), n(0n)),
	wrongHash: counts(lost, lost),
}

it("passes each read's exact counts and a refused wrong hash, and names a fourth birth's gap", () => {
	expect(birthChecks(reads, 9)).toBe("4 births declared, 2 shields and 1 request payments landed")
	const fails = (o: Partial<typeof reads>, message: string) => expect(() => birthChecks({ ...reads, ...o }, 9)).toThrow(message)
	fails({ firstShield: counts(n(0n), n(0n)) }, "at the first shield's block: 0 shields and 0 payments, not 1 and 0")
	fails({ beforeSecond: all }, "before the second shield: 2 shields and 1 payments, not 1 and 0")
	fails({ beforePayment: all }, "before the payment: 2 shields and 1 payments, not 2 and 0")
	fails({ payment: first }, "at the payment's block: 1 shields and 0 payments, not 2 and 1")
	fails({ tip: counts(lost, n(1n)) }, "at the tip: indeterminate: block 3 is gone shields")
	fails({ otherContract: first }, "on another contract: 1 shields and 0 payments, not 0 and 0")
	fails({ wrongHash: counts(lost, n(0n)) }, "anchored at a hash the node never had: payments counted 0")
})
