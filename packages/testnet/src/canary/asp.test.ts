import { Fr } from "@aztec-labs/foundation/curves/bn254"
import type { AspRecordTrust, SignedAspLists, ValidityLink } from "@pp/bridge-core/validity-request"
import type { Hex } from "viem"
import { describe, expect, it, vi } from "vitest"
import { ASP_MARGIN_SEC, aspTrustOf, fittingRecord, latestAspRecord, recordFit } from "./asp"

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

describe("the preflight's wait for a record that fits the tip", () => {
	const t = { windowSec: 900n, marginSec: 300n } as AspRecordTrust
	const at = (signedAt: bigint) => ({ signed: { signedAt } }) as SignedAspLists
	/** The bot's records and the node's tip times, one per read, the last repeated; `bad` fails every verify. */
	function io(records: SignedAspLists[], tips: bigint[], bad?: string) {
		const reads = { records: 0, verified: [] as bigint[] }
		return {
			reads,
			record: async () => records[Math.min(reads.records++, records.length - 1)],
			tipTime: async () => tips[Math.min(reads.records - 1, tips.length - 1)],
			verify: (_: SignedAspLists, anchorTime: bigint) => {
				reads.verified.push(anchorTime)
				if (bad) throw new Error(bad)
			},
		}
	}
	const soon = () => ({ deadline: Date.now() + 5_000, pollMs: 1, log: () => {} })

	it("reads again while the record is ahead of the tip or stale, and takes the first that fits", async () => {
		const ahead = io([at(150n)], [100n, 120n, 200n])
		await fittingRecord(ahead, t, soon())
		expect([ahead.reads.records, ahead.reads.verified.at(-1)]).toEqual([3, 200n])
		const stale = io([at(100n), at(1_000n)], [1_000n])
		await fittingRecord(stale, t, soon())
		expect(stale.reads.records).toBe(2)
	})

	it("refuses at once a record that fails at its own signing time, and one still ahead or stale at its deadline", async () => {
		const forged = io([at(150n)], [100n], "ASP_RECORD_SIGNATURE")
		await expect(fittingRecord(forged, t, soon())).rejects.toMatchObject({
			guard: "bot",
			message: expect.stringContaining("ASP_RECORD_SIGNATURE"),
		})
		expect([forged.reads.records, forged.reads.verified]).toEqual([1, [150n]])
		const late = io([at(100n)], [10_000n])
		await expect(fittingRecord(late, t, { deadline: Date.now(), pollMs: 1, log: () => {} })).rejects.toMatchObject({
			guard: "bot",
			message: expect.stringContaining("stale at the node's tip"),
		})
		await expect(fittingRecord(io([], [1n]), t, soon())).rejects.toMatchObject({ guard: "bot" })
	})

	it("sleeps no further than its deadline, and says once that it waits", async () => {
		const log = vi.fn()
		const t0 = Date.now()
		const run = fittingRecord(io([at(100n)], [10_000n]), t, { deadline: t0 + 50, pollMs: 60_000, log })
		await expect(run).rejects.toMatchObject({ guard: "bot" })
		expect([Date.now() - t0 < 2_000, log.mock.calls.length]).toEqual([true, 1])
	})
})
