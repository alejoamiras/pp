import * as fc from "fast-check"
import type { Hex } from "viem"
import { describe, expect, it } from "vitest"
import { propertyParams } from "../../../../vitest.base"
import { messageIndices } from "./exits"

/** One to eight hashes (a transaction's message limit), so repeats and shortages occur by construction. */
const pool = fc.uniqueArray(fc.stringMatching(/^[0-9a-f]{64}$/), { minLength: 1, maxLength: 8, size: "max" })
// Eight distinct hashes, a transaction's most, with the messages in the reverse of the tickets' order.
const EIGHT = Array.from({ length: 8 }, (_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}` as Hex)
const drawn = (hashes: readonly string[]) =>
	fc.array(
		fc.mixedCase(fc.constantFrom(...hashes)).map((h) => `0x${h}` as Hex),
		{ maxLength: 12, size: "max" },
	)

/** The k-th ticket for a hash takes that hash's k-th occurrence, compared without case, or none once they run out. */
function queued(tickets: readonly Hex[], messages: readonly Hex[]): (number | undefined)[] {
	const queues = new Map<string, number[]>()
	for (const [i, m] of messages.entries()) queues.set(m.toLowerCase(), [...(queues.get(m.toLowerCase()) ?? []), i])
	return tickets.map((t) => queues.get(t.toLowerCase())?.shift())
}

describe("messageIndices", () => {
	const name = "each ticket takes its hash's next unused occurrence, or none once its hash has no occurrence left"
	const p = propertyParams(import.meta.url, name, 300, 1_500)
	it(
		name,
		() => {
			fc.assert(
				fc.property(
					pool.chain((hs) => fc.tuple(drawn(hs), drawn(hs))),
					([tickets, messages]) => {
						// Before the call, so an implementation that reorders its inputs cannot move the oracle with it.
						const expected = queued(tickets, messages)
						const short = [...new Set(tickets.map((t) => t.toLowerCase()))].reduce((n, h) => {
							const over =
								tickets.filter((t) => t.toLowerCase() === h).length - messages.filter((m) => m.toLowerCase() === h).length
							return n + Math.max(0, over)
						}, 0)
						const got = messageIndices(tickets, messages)
						expect(got).toEqual(expected)
						expect(got, "one entry per ticket").toHaveLength(tickets.length)
						expect(
							got.filter((i) => i === undefined),
							"none exactly for each ticket past its hash's occurrences",
						).toHaveLength(short)
						const found = got.filter((i) => i !== undefined)
						expect(new Set(found).size, "distinct indices").toBe(found.length)
					},
				),
				{ ...p.fc, examples: [[[EIGHT, [...EIGHT].reverse()]]] },
			)
		},
		p.testTimeout,
	)
})
