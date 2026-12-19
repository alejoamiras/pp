import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { describe, expect, it } from "vitest"
import { CompleteAddressSchema, LinkCoreSchema, PublicKeysSchema } from "./requests"

const json = (v: unknown) => JSON.parse(jsonStringify(v))

describe("request schemas", () => {
	it("take each value only in the canonical form jsonStringify writes, never with bytes or digits around it", async () => {
		const owner = await CompleteAddress.random()
		// Its schema is typed `never`, so the parse is compared by its canonical text.
		expect(String(await CompleteAddressSchema.parseAsync(json(owner)))).toBe(owner.toString())
		expect((await CompleteAddressSchema.safeParseAsync(`${json(owner)}00`)).success).toBe(false)

		const keys = json(owner.publicKeys)
		expect(PublicKeysSchema.parse(keys).equals(owner.publicKeys)).toBe(true)
		expect(PublicKeysSchema.safeParse({ ...keys, ivpkM: `${keys.ivpkM}00` }).success).toBe(false)
		expect(PublicKeysSchema.safeParse({ ...keys, npkMHash: `0x00${keys.npkMHash.slice(2)}` }).success).toBe(false)

		const core = {
			chainId: "31337",
			rollupVersion: (2n ** 256n - 1n).toString(),
			teeRegistry: `0x${"11".repeat(20)}`,
			teeL2Recipient: `0x${"22".repeat(32)}`,
			hub: `0x${"13".repeat(32)}`,
			token: `0x${"14".repeat(32)}`,
			portal: `0x${"55".repeat(20)}`,
		}
		expect(LinkCoreSchema.parse(core)).toMatchObject({ chainId: 31337n, rollupVersion: 2n ** 256n - 1n })
		for (const chainId of ["", "-1", "01", "1e3", " 1", "0x7a69", "1".repeat(79)])
			expect(LinkCoreSchema.safeParse({ ...core, chainId }).success, `chainId ${JSON.stringify(chainId)}`).toBe(false)
		// The shapes are right, but no link holds these: every address is nonzero, an Aztec address is below the field
		// modulus, and the chain id (from 1) and rollup version fit a uint256.
		const p = `0x${"30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001"}`
		for (const [field, v] of [
			["token", p],
			["token", `0x${"00".repeat(32)}`],
			["hub", `0x${"ff".repeat(32)}`],
			["teeL2Recipient", `0x${"00".repeat(32)}`],
			["chainId", "0"],
			["teeRegistry", `0x${"00".repeat(20)}`],
			["portal", `0x${"00".repeat(20)}`],
			["chainId", (2n ** 256n).toString()],
			["rollupVersion", (2n ** 256n).toString()],
		])
			expect(LinkCoreSchema.safeParse({ ...core, [field]: v }).success, `${field} ${v}`).toBe(false)
	})
})
