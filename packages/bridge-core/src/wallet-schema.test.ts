import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import { getSchemaParameters, getSchemaReturnType, parseWithOptionals, schemaHasMethod } from "@aztec-labs/foundation/schemas"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
	registerWalletSchema,
	SEAL_VALIDITY_REQUEST,
	SealValidityRequestSchema,
	SealValidityResultSchema,
	WALLET_REFUSALS,
} from "./wallet-schema"

const ok = { ok: true, payload: `0x${"ab".repeat(80)}`, responseKey: `0x${"cd".repeat(16)}` }

describe("wallet schema", () => {
	it("refuses with one closed list, the wallet's own checks in order and the pin's codes in between", () => {
		expect(WALLET_REFUSALS).toEqual([
			"INVALID_REQUEST",
			"PIN_MISSING",
			"L1_UNAVAILABLE",
			"DEPLOYMENT_MISMATCH",
			"CODE_MISMATCH",
			"PCR0_REFUSED",
			"TEE_NOT_REGISTERED",
			"ENC_KEY_INVALID",
			"CONSENT_DENIED",
			"ACCOUNT_NOT_HELD",
			"ACCOUNT_NOT_DEDICATED",
		])
	})

	it("takes a sealed request or one listed code, and nothing beside either", () => {
		expect(SealValidityResultSchema.parse(ok)).toEqual(ok)
		expect(SealValidityResultSchema.parse({ ok: false, refusal: "CONSENT_DENIED" })).toEqual({ ok: false, refusal: "CONSENT_DENIED" })
		const refused = [
			{ ...ok, note: "x" },
			{ ok: false, refusal: "CONSENT_DENIED", detail: "x" },
			{ ok: false, refusal: "EVIDENCE_MISSING" },
			{ ok: false, refusal: "consent_denied" },
			{ ...ok, payload: ok.payload.toUpperCase().replace("0X", "0x") },
			{ ...ok, payload: "0x" },
			{ ...ok, payload: `${ok.payload}a` },
			{ ...ok, responseKey: `0x${"cd".repeat(15)}` },
			{ ...ok, responseKey: `0x${"cd".repeat(17)}` },
			{ ok: true, payload: ok.payload },
			{ ok: "true", payload: ok.payload, responseKey: ok.responseKey },
			{ payload: ok.payload, responseKey: ok.responseKey },
		]
		for (const r of refused) expect(SealValidityResultSchema.safeParse(r).success, JSON.stringify(r)).toBe(false)
	})

	it("adds only its own method to a schema, once, and refuses a name another patch holds", () => {
		const other = z.function({ input: z.tuple([]), output: z.void() })
		const schema: Record<string, unknown> = { getAccounts: other }
		registerWalletSchema(schema)
		registerWalletSchema(schema)
		expect(schema).toEqual({ getAccounts: other, [SEAL_VALIDITY_REQUEST]: SealValidityRequestSchema })
		expect(schema.getAccounts).toBe(other)
		expect(() => registerWalletSchema({ [SEAL_VALIDITY_REQUEST]: other })).toThrow(/another patch/)
	})

	it("is a method the SDK validates on both sides once registered", async () => {
		expect(schemaHasMethod(WalletSchema, SEAL_VALIDITY_REQUEST)).toBe(false)
		registerWalletSchema(WalletSchema)
		expect(schemaHasMethod(WalletSchema, SEAL_VALIDITY_REQUEST)).toBe(true)
		const entry = (WalletSchema as unknown as Record<string, typeof SealValidityRequestSchema>)[SEAL_VALIDITY_REQUEST]!
		await expect(parseWithOptionals(["{}", "0x01"], getSchemaParameters(entry))).resolves.toEqual(["{}", "0x01"])
		await expect(parseWithOptionals([{}, "0x01"], getSchemaParameters(entry))).rejects.toThrow()
		await expect(getSchemaReturnType(entry).parseAsync(ok)).resolves.toEqual(ok)
		await expect(getSchemaReturnType(entry).parseAsync({ ok: false, refusal: "NOT_A_CODE" })).rejects.toThrow()
	})
})
