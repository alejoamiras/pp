import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import type { ValidityRequestV1 } from "@pp/tee-policy/policy-signer"
import { describe, expect, it } from "vitest"
import { PolicySignerRefused } from "../policy-signer"
import { payloadWithS1, sealForEnclave } from "./signed-payload"

const REQUEST = { kind: "claims", outputs: [], seed: 7n } as unknown as ValidityRequestV1

describe("a validity request the page sends", () => {
	it("is sealed as the wallet seals it: a signValidity call carrying the request, to the pinned enclave key's point", async () => {
		const sealed = { payload: new Uint8Array([1]), responseKey: new Uint8Array([2]) }
		const calls: unknown[] = []
		const encKey = { x: `0x${"0a".repeat(32)}`, y: `0x${"0b".repeat(32)}` } as const
		const got = await sealForEnclave(encKey, REQUEST, async (recipient, plaintext) => {
			calls.push([recipient, new TextDecoder().decode(plaintext)])
			return sealed
		})
		expect(got).toBe(sealed)
		expect(calls).toEqual([
			[
				{ x: new Uint8Array(32).fill(0x0a), y: new Uint8Array(32).fill(0x0b) },
				`{"method":"signValidity","params":${jsonStringify(REQUEST)}}`,
			],
		])
	})

	it("refused by the signer yields its code and no payload, and reads no chain", async () => {
		let reads = 0
		const refused = payloadWithS1({
			signer: async () => JSON.stringify({ ok: false, error: "BUSY" }),
			sealed: { payload: new Uint8Array(1), responseKey: new Uint8Array(16) },
			reader: {
				readContract: async () => {
					reads++
					throw new Error("unread")
				},
			},
			request: REQUEST,
		} as unknown as Parameters<typeof payloadWithS1>[0])
		await expect(refused).rejects.toBeInstanceOf(PolicySignerRefused)
		await expect(refused).rejects.toMatchObject({ code: "BUSY" })
		expect(reads).toBe(0)
	})
})
