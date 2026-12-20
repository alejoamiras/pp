import { GrumpkinScalar } from "@aztec-labs/foundation/curves/grumpkin"
import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { describe, expect, it } from "vitest"
import { ValidityRequestV1Schema } from "../src/requests"
import { syntheticValidityDraft } from "./synthetic"

describe("syntheticValidityDraft", () => {
	it("is a request the schema takes once each spend has a binder, and refuses for the binder alone before", async () => {
		const owner = await CompleteAddress.random()
		const draft = await syntheticValidityDraft(owner)
		const spends = draft.spends as Record<string, unknown>[]
		expect(spends).toHaveLength(1)
		expect(spends.filter((s) => "binder" in s)).toEqual([])

		const bare = await ValidityRequestV1Schema.safeParseAsync(draft)
		expect(bare.error?.issues.map((i) => i.path.join("."))).toEqual(["spends.0.binder"])

		const nhkM: string = JSON.parse(jsonStringify(GrumpkinScalar.random()))
		const filled = { ...draft, spends: spends.map((s) => ({ ...s, binder: { kind: "masterNhk", nhkM } })) }
		const parsed = await ValidityRequestV1Schema.safeParseAsync(filled)
		expect(parsed.error).toBeUndefined()
		expect(String(parsed.data?.spends[0]?.owner)).toBe(owner.toString())
	})
})
