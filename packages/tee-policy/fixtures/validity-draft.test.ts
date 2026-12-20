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

	it("refuses a spend without its S1's anchor, at that path", async () => {
		const draft = await syntheticValidityDraft(await CompleteAddress.random())
		const nhkM: string = JSON.parse(jsonStringify(GrumpkinScalar.random()))
		const spends = (draft.spends as { creation: Record<string, unknown> }[]).map(
			({ creation: { s1Anchor: _, ...creation }, ...s }) => ({
				...s,
				creation,
				binder: { kind: "masterNhk", nhkM },
			}),
		)
		const parsed = await ValidityRequestV1Schema.safeParseAsync({ ...draft, spends })
		expect(parsed.error?.issues.map((i) => i.path.join("."))).toEqual(["spends.0.creation.s1Anchor"])
	})
})
