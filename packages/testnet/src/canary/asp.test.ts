import { Fr } from "@aztec-labs/foundation/curves/bn254"
import { ASP_RECORD_MARGIN_SEC, aspTrustOf as sharedAspTrustOf } from "@pp/bridge-core/asp-record"
import type { AspRecordTrust, SignedAspLists, ValidityLink } from "@pp/bridge-core/validity-request"
import { describe, expect, it, vi } from "vitest"
import { outcomeOf } from "../report"
import { fittingRecord, latestAspRecord, recordFit, screenedTrustOf } from "./asp"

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
	const REGISTRY = new Fr(0x22n)
	const link = (args: Fr[], registry = REGISTRY) =>
		({
			core: { chainId: 11155111n, rollupVersion: 7n },
			proof: { hubPreimage: { constructorArgs: [Fr.ZERO, Fr.ZERO, registry] }, aspRegistryPreimage: { constructorArgs: args } },
		}) as unknown as ValidityLink
	const asp = (signer: Fr, window: Fr) => [Fr.ZERO, Fr.ZERO, Fr.ZERO, signer, window]

	it("is the page's and the wallet's: the registry's key and window, the hub's registry, and the wallet's margin", () => {
		const l = link(asp(new Fr(0xa5n), new Fr(900n)))
		expect(screenedTrustOf(l)).toEqual(sharedAspTrustOf(l))
		expect(screenedTrustOf(l)).toEqual({
			signer: `0x${"a5".padStart(40, "0")}`,
			windowSec: 900n,
			binding: { chainId: 11155111n, rollupVersion: 7n, registry: REGISTRY.toString() },
			marginSec: ASP_RECORD_MARGIN_SEC,
		})
	})

	// A refusal before any key, as the bot guard, exit 2: the outcome these had before the shared trust, but for the
	// "missing" preimage, which then failed as BOT_RECORD (FAILED, exit 1).
	const REFUSED_BOT = { exitClass: "REFUSED", exitCode: 2, errorClass: "bot" }
	const refusal = (f: () => unknown): Error => {
		try {
			f()
		} catch (e) {
			return e as Error
		}
		throw new Error("expected a refusal")
	}

	it("refuses as the bot guard a preimage whose key or window is missing, zero or out of bounds, or a hub naming no registry", () => {
		const bad: [string, ValidityLink][] = [
			["missing", link([Fr.ZERO, Fr.ZERO, Fr.ZERO])],
			["zero key", link(asp(Fr.ZERO, new Fr(900n)))],
			["zero window", link(asp(new Fr(0xa5n), Fr.ZERO))],
			["window past u32", link(asp(new Fr(0xa5n), new Fr(1n << 32n)))],
			["zero registry", link(asp(new Fr(0xa5n), new Fr(900n)), Fr.ZERO)],
		]
		for (const [name, l] of bad) {
			const e = refusal(() => screenedTrustOf(l))
			expect([e.message, outcomeOf(e)], name).toEqual([
				"bot: the link's preimages hold no usable ASP key, window or registry (MANIFEST_INCOMPLETE)",
				REFUSED_BOT,
			])
		}
		expect(refusal(() => screenedTrustOf({ ...link([]), proof: {} } as unknown as ValidityLink))).toBeInstanceOf(TypeError)
	})

	it("refuses as the bot guard, naming the window, a window that leaves nothing of the margin", () => {
		for (const w of [ASP_RECORD_MARGIN_SEC - 1n, ASP_RECORD_MARGIN_SEC]) {
			const e = refusal(() => screenedTrustOf(link(asp(new Fr(0xa5n), new Fr(w)))))
			expect([e.message, outcomeOf(e)]).toEqual([
				`bot: the ASP registry's window of ${w} s leaves nothing of the 300 s margin a request keeps for its transaction`,
				REFUSED_BOT,
			])
		}
		expect(screenedTrustOf(link(asp(new Fr(0xa5n), new Fr(ASP_RECORD_MARGIN_SEC + 1n)))).windowSec).toBe(301n)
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
