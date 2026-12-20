import { Fr } from "@aztec-labs/aztec.js/fields"
import { l2ToL1MessageHash } from "@pp/bridge-spec/cosign"
import { ragequitContentV1 } from "@pp/bridge-spec"
import { describe, expect, it, vi } from "vitest"
import { EXIT, SYNTHETIC_CORE as CORE, settleWorld } from "../fixtures/synthetic"
import { checkAspLiveness } from "./asp"
import { publicInput } from "./constrained"
import { checkConservation } from "./conservation"
import { checkSettle } from "./settle"

const spy = vi.hoisted(() => ({ calls: 0 }))

// Every import of the ASP module, the policy's own included, gets the counting one.
vi.mock("./asp", async (original) => {
	const real = await original<typeof import("./asp")>()
	return {
		...real,
		checkAspLiveness: (...args: Parameters<typeof real.checkAspLiveness>) => {
			spy.calls++
			return real.checkAspLiveness(...args)
		},
	}
})

describe("a ragequit never consults the ASP", () => {
	it("checks a ragequit's conservation and settles its message without one call to the ASP module", async () => {
		const label = 7n
		checkConservation({
			inputs: [{ label, value: 25n, nullifier: 1n }],
			outputs: [],
			exits: [[{ label, value: 25n }]],
		})
		const ragequit = Fr.fromHexString(
			l2ToL1MessageHash({ ...CORE, content: ragequitContentV1({ payee: EXIT.payee, amount: EXIT.amount, label }) }),
		)
		const world = await settleWorld(CORE, { messages: () => [Fr.random(), ragequit], exits: () => [ragequit] })
		await checkSettle(world.request)
		expect(spy.calls).toBe(0)
	})

	it("counts a call, so the zero above is the spy's", () => {
		const trust: Parameters<typeof checkAspLiveness>[1] = {
			signer: publicInput(EXIT.payee, "a test"),
			windowSec: publicInput(600n, "a test"),
			binding: publicInput({ chainId: CORE.chainId, rollupVersion: CORE.rollupVersion, registry: CORE.hub }, "a test"),
			anchorTime: publicInput(0n, "a test"),
		}
		expect(() => checkAspLiveness(undefined, trust)).toThrow("S1_ASP_MISSING")
		expect(spy.calls).toBe(1)
	})
})
