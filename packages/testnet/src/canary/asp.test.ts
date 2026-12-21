import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AspRecordTrust, SignedAspLists, ValidityLink } from "@pp/bridge-core/validity-request"
import type { Hex } from "viem"
import { describe, expect, it, vi } from "vitest"
import { ASP_MARGIN_SEC, aspTrustOf, latestAspRecord, recordFit } from "./asp"

const BOT = "http://127.0.0.1:9"

describe("the bot's latest record", () => {
	const answering = (res: Response) => vi.fn(async (_url: string) => res) as unknown as typeof fetch

	it("is undefined while the bot has signed none", async () => {
		const f = answering(new Response("", { status: 404 }))
		await expect(latestAspRecord(BOT, f)).resolves.toBeUndefined()
		expect(vi.mocked(f).mock.calls[0]?.[0]).toBe(`${BOT}/v1/records/latest`)
	})

	it.each([
		["any other status", new Response("{}", { status: 500 }), /^BOT_RECORD: HTTP 500 for the bot's latest record$/],
		[
			"a body that is not a signed record",
			new Response(JSON.stringify({ version: 1 })),
			/^BOT_RECORD: the bot's latest record does not parse/,
		],
		["a body that is not JSON", new Response("<html>"), /^BOT_RECORD: the bot's latest record does not parse/],
	])("fails BOT_RECORD on %s", async (_, res, why) => {
		await expect(latestAspRecord(BOT, answering(res))).rejects.toMatchObject({
			errorClass: "BOT_RECORD",
			message: expect.stringMatching(why),
		})
	})
})

describe("the ASP trust", () => {
	const REGISTRY = `0x${"22".repeat(32)}` as Hex
	const link = (args: Fr[]) =>
		({
			core: { chainId: 11155111, rollupVersion: 7n },
			proof: { aspRegistryPreimage: { constructorArgs: args } },
		}) as unknown as ValidityLink

	it("takes the key and window the registry's preimage commits to, bound to the link's chain, rollup and registry", () => {
		const args = [Fr.ZERO, Fr.ZERO, Fr.ZERO, new Fr(0xa5n), new Fr(900n)]
		expect(aspTrustOf(link(args), REGISTRY)).toEqual({
			signer: `0x${"a5".padStart(40, "0")}`,
			windowSec: 900n,
			binding: { chainId: 11155111, rollupVersion: 7n, registry: REGISTRY },
			marginSec: ASP_MARGIN_SEC,
		})
	})

	it("fails BOT_RECORD on a preimage that holds no key and window", () => {
		expect(() => aspTrustOf(link([Fr.ZERO, Fr.ZERO, Fr.ZERO]), REGISTRY)).toThrow(
			/^BOT_RECORD: the ASP registry's preimage holds no key and window$/,
		)
	})
})

describe("a record's fit for an anchor", () => {
	const t = { windowSec: 900n, marginSec: 300n } as AspRecordTrust
	const signedAt = 10_000n
	const x = { signed: { signedAt } } as SignedAspLists

	it("fits from its signing to the window less the margin, is ahead of an earlier anchor and stale after", () => {
		const at = (age: bigint) => recordFit(x, t, signedAt + age)
		expect([at(0n), at(600n), at(601n), at(-1n)]).toEqual(["fits", "fits", "stale", "ahead"])
	})
})
