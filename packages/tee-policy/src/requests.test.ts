import { jsonStringify } from "@aztec-labs/foundation/json-rpc"
import { CompleteAddress } from "@aztec-labs/stdlib/contract"
import { describe, expect, it } from "vitest"
import { SYNTHETIC_CORE, settleWorld } from "../fixtures/synthetic"
import {
	AspLivenessSchema,
	CompleteAddressSchema,
	LinkCoreSchema,
	PublicKeysSchema,
	SettleRequestV2Schema,
	SettleV2Schema,
} from "./requests"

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

	it("take a settle's checkpoint only from 1 to 2^256 - 1, the numbers the portal's checkpoint can hold", async () => {
		const wire = JSON.parse(jsonStringify((await settleWorld(SYNTHETIC_CORE)).request))
		const takes = async (n: bigint) => (await SettleRequestV2Schema.safeParseAsync({ ...wire, checkpointNumber: n.toString() })).success
		expect(await Promise.all([0n, 1n, 2n ** 256n - 1n, 2n ** 256n].map(takes))).toEqual([false, true, true, false])
	})

	it("take a co-signature's checkpoint only from 1 to 2^256 - 1, as its request's", () => {
		const settle = { signature: `0x${"11".repeat(65)}`, exitId: `0x${"22".repeat(32)}` }
		const takes = (n: bigint) => SettleV2Schema.safeParse({ ...settle, checkpointNumber: n.toString() }).success
		expect([0n, 1n, 2n ** 256n - 1n, 2n ** 256n].map(takes)).toEqual([false, true, true, false])
	})
})

describe("the ASP part's schema", () => {
	const p = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
	const record = { sequence: "7", poolRoot: "1", birthRoot: "0", l1Block: "100", rootTime: "1800000000", root: "2", priorRoot: "0" }
	const liveness = { record, signedAt: "1800000060", signature: `0x${"11".repeat(64)}1b` }

	it("takes a signed record with each word in its range and a 65-byte signature", () => {
		expect(AspLivenessSchema.parse(liveness)).toEqual({
			record: { sequence: 7n, poolRoot: 1n, birthRoot: 0n, l1Block: 100n, rootTime: 1_800_000_000n, root: 2n, priorRoot: 0n },
			signedAt: 1_800_000_060n,
			signature: liveness.signature,
		})
	})

	it("refuses a u64 word past 2^64 - 1, a root at p and a short signature", () => {
		const bad: [string, unknown][] = [
			["sequence", { ...liveness, record: { ...record, sequence: (2n ** 64n).toString() } }],
			["l1Block", { ...liveness, record: { ...record, l1Block: (2n ** 64n).toString() } }],
			["rootTime", { ...liveness, record: { ...record, rootTime: (2n ** 64n).toString() } }],
			["signedAt", { ...liveness, signedAt: (2n ** 64n).toString() }],
			["poolRoot", { ...liveness, record: { ...record, poolRoot: p.toString() } }],
			["birthRoot", { ...liveness, record: { ...record, birthRoot: p.toString() } }],
			["root", { ...liveness, record: { ...record, root: p.toString() } }],
			["priorRoot", { ...liveness, record: { ...record, priorRoot: p.toString() } }],
			["signature", { ...liveness, signature: `0x${"11".repeat(64)}` }],
		]
		for (const [why, v] of bad) expect(AspLivenessSchema.safeParse(v).success, why).toBe(false)
		expect(AspLivenessSchema.safeParse({ ...liveness, record: { ...record, sequence: (2n ** 64n - 1n).toString() } }).success).toBe(
			true,
		)
	})
})
