import { WalletSchema } from "@aztec-labs/aztec.js/wallet"
import {
	registerWalletSchema,
	SealSpendRequestSchema,
	SendSealedSpendSchema,
	SPEND_SEAL_REQUEST,
	SPEND_SEND_SEALED,
} from "@pp/bridge-core/wallet-schema"
import { describe, expect, it } from "vitest"

const NULO = ["registerToken", "isTokenRegistered", "grantPublicAuthwit", "getWalletFeatures"]

describe("the frame's WalletSchema", () => {
	it("gains this repository's two methods after Nulo's patch, and Nulo's four entries stay as that patch left them", async () => {
		await import("@nulo-sh/wallet-sdk-schema-patch/register")
		const schema = WalletSchema as unknown as Record<string, unknown>
		const before = { ...schema }
		expect(NULO.filter((k) => k in before)).toEqual(NULO)
		registerWalletSchema(WalletSchema)
		expect(Object.keys(schema).sort()).toEqual([...Object.keys(before), SPEND_SEAL_REQUEST, SPEND_SEND_SEALED].sort())
		for (const [k, v] of Object.entries(before)) expect(schema[k], k).toBe(v)
		expect(schema[SPEND_SEAL_REQUEST]).toBe(SealSpendRequestSchema)
		expect(schema[SPEND_SEND_SEALED]).toBe(SendSealedSpendSchema)
	})
})
