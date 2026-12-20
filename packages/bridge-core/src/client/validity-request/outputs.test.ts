import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address"
import type { OffchainEffect } from "@aztec-labs/stdlib/tx"
import { describe, expect, it } from "vitest"
import { OUTPUT_EFFECT_ID, outputsOf, ValidityRequestError } from "."

const refusal = (f: () => unknown) => {
	try {
		f()
		return undefined
	} catch (e) {
		return e instanceof ValidityRequestError ? e.code : `threw ${e}`
	}
}

describe("outputsOf", () => {
	it("reads the token's protected outputs in the order it wrote them, past every other effect", async () => {
		const [token, other, owner] = await Promise.all([0, 1, 2].map(() => AztecAddress.random()))
		const fields = (o: { randomness: bigint; label: bigint; value: bigint }) => [
			OUTPUT_EFFECT_ID,
			owner!.toField(),
			new Fr(10n),
			new Fr(o.randomness),
			new Fr(o.label),
			new Fr(o.value),
		]
		const first = { randomness: 0xa1n, label: 7n, value: 40n }
		const second = { randomness: 0xa2n, label: 8n, value: (1n << 128n) - 1n }
		const effect = (contractAddress: AztecAddress, data: Fr[]): OffchainEffect => ({ contractAddress, data })
		const simulation = {
			offchainEffects: [
				effect(other!, fields({ randomness: 0xbn, label: 7n, value: 1n })),
				effect(token!, fields(first)),
				effect(token!, [new Fr(0x0dd0n), ...fields(first).slice(1)]),
				effect(token!, fields(second)),
			],
		}
		const note = (o: typeof first) => ({ owner, label: new Fr(o.label), value: o.value, randomness: new Fr(o.randomness) })
		expect(outputsOf(simulation, token!)).toEqual([note(first), note(second)])
		expect(outputsOf({ offchainEffects: [] }, token!)).toEqual([])
		const bent = (i: number, f: Fr) => ({ offchainEffects: [effect(token!, fields(first).with(i, f))] })
		const refused = [
			{ offchainEffects: [effect(token!, fields(first).slice(0, 5))] },
			bent(2, new Fr(11n)),
			bent(3, Fr.ZERO),
			bent(5, new Fr(1n << 128n)),
		]
		for (const s of refused) expect(refusal(() => outputsOf(s, token!))).toBe("INPUT_INVALID")
	})
})
