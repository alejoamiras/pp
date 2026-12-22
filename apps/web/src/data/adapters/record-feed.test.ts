import { Fr } from "@aztec-labs/aztec.js/fields"
import type { ValidityLink } from "@pp/bridge-core/validity-request"
import { describe, expect, test, vi } from "vitest"
import { codeOf } from "../errors"
import { ASP_KEY, BINDING, MARGIN, served, TRUST, WINDOW } from "../../test-utils/asp-record"
import { virtualTimer } from "../../test-utils/timer"
import { recordEveryMs, recordFeed } from "./record-feed"
import { RECORD_LIMITS } from "./screened-record"

/** A link whose ASP registry holds the fixture's key and the window `windowSec`. */
const linkWith = (windowSec = WINDOW) =>
	({
		core: { chainId: BigInt(BINDING.chainId), rollupVersion: BINDING.rollupVersion },
		proof: {
			hubPreimage: { constructorArgs: [new Fr(1n), new Fr(2n), Fr.fromHexString(BINDING.registry)] },
			aspRegistryPreimage: {
				constructorArgs: [new Fr(1n), new Fr(2n), new Fr(3n), new Fr(BigInt(ASP_KEY.address)), new Fr(windowSec)],
			},
		},
	}) as unknown as ValidityLink

/** The feed over a bot whose answers are `answers`, one per read, the last from then on; each fetch is logged. */
function feedOver(answers: (() => Response | Promise<Response>)[], windowSec = WINDOW) {
	const urls: string[] = []
	const queue = [...answers]
	const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
		urls.push(String(url))
		const next = queue.length > 1 ? queue.shift() : queue[0]
		if (!next) throw new Error("no answer")
		return next()
	})
	const feed = recordFeed({
		link: async () => linkWith(windowSec),
		botUrl: "http://bot",
		fetch: fetchFn as typeof fetch,
		timer: virtualTimer(),
	})
	return { feed, urls }
}

const refusal = (p: Promise<unknown>) =>
	p.then(
		() => "taken",
		(e: unknown) => codeOf(e),
	)

describe("the page's ASP record, read in the background", () => {
	// Fails if a read that fails, or brings text that is no record, replaces the record held: one bad answer from the bot
	// would leave the next send with nothing, or with that text.
	test("keeps the last record read that parses, through a 404, a failed download and a malformed one", async () => {
		const [a, b] = [served({ signedAt: 1n }), served()]
		const { feed, urls } = feedOver([
			() => new Response(a),
			() => new Response(b),
			() => new Response("{}"),
			() => new Response(null, { status: 404 }),
			() => Promise.reject(new Error("offline")),
		])
		for (let i = 0; i < 5; i++) await feed.read()
		expect(await feed.lastRead()).toBe(b)
		expect(urls).toEqual(Array(5).fill("http://bot/v1/records/latest"))
	})

	// Fails if the read takes another bound than the wallet's: a smaller one (the list snapshot's) refuses a record the
	// wallet takes, and a larger one holds a record it refuses at the seal.
	test("holds a record at the wallet's size bound, and keeps it through one a byte past that bound", async () => {
		const padded = (text: string, bytes: number) => text + " ".repeat(bytes - new TextEncoder().encode(text).length)
		const atBound = padded(served({ signedAt: 1n }), RECORD_LIMITS.maxBytes)
		const past = padded(served(), RECORD_LIMITS.maxBytes + 1)
		const { feed } = feedOver([() => new Response(atBound), () => new Response(past)])
		await feed.read()
		expect(await feed.lastRead()).toBe(atBound)
		await feed.read()
		expect(await feed.lastRead()).toBe(atBound)
	})

	// Fails if a send that finds a read under way starts a download of its own, or takes the record held before it.
	test("a send waits for the read under way and takes what it brings, asking the bot nothing itself", async () => {
		let release = (_r: Response) => {}
		const { feed, urls } = feedOver([() => new Response(served({ signedAt: 1n })), () => new Promise<Response>((r) => (release = r))])
		await feed.read()
		const reading = feed.read()
		const taken = feed.lastRead()
		await vi.waitFor(() => expect(urls).toHaveLength(2))
		release(new Response(served()))
		await reading
		expect(await taken).toBe(served())
		expect(urls).toHaveLength(2)
	})

	// Fails if a read that comes while one is under way downloads again: the download that ends last would set the record
	// held, an older one included.
	test("a read that comes while one is under way shares it, so one download sets the record held", async () => {
		const answers: ((r: Response) => void)[] = []
		const { feed, urls } = feedOver([() => new Promise<Response>((r) => answers.push(r))])
		const reads = [feed.read(), feed.read()]
		await vi.waitFor(() => expect(urls.length).toBeGreaterThan(0))
		await new Promise((r) => setTimeout(r, 0))
		for (const answer of answers) answer(new Response(served()))
		await Promise.all(reads)
		expect(urls).toHaveLength(1)
		expect(await feed.lastRead()).toBe(served())
	})

	// Fails if a send with no record held and no read under way reads the bot itself, or says something other than that
	// the record is missing.
	test("with nothing held and no read under way, a send is refused as missing, reading nothing", async () => {
		const { feed, urls } = feedOver([() => new Response(null, { status: 404 })])
		expect(await refusal(feed.lastRead())).toBe("ASP_RECORD_MISSING")
		await feed.read()
		expect(await refusal(feed.lastRead())).toBe("ASP_RECORD_MISSING")
		expect(urls).toHaveLength(1)
	})

	// Fails if the interval is a copied number rather than the trust's, if a window from the chain can bring it under 30 s
	// or past what the browser's timer holds (a longer one fires at once), or if a trust that leaves no age reads the bot:
	// any of these would read it without pause.
	test("reads every tenth of the oldest age a send takes, from 30 s to the browser's longest timer, and refuses a trust that leaves none", async () => {
		expect(recordEveryMs({ ...TRUST, windowSec: 900n, marginSec: 300n })).toBe(60_000)
		expect(recordEveryMs({ ...TRUST, windowSec: 661n, marginSec: 300n })).toBe(36_100)
		expect(recordEveryMs({ ...TRUST, windowSec: 2n ** 32n - 1n, marginSec: 300n })).toBe(2 ** 31 - 1)
		expect(recordEveryMs({ ...TRUST, windowSec: 302n, marginSec: 300n })).toBe(30_000)
		const { feed, urls } = feedOver([() => new Response(served())], MARGIN)
		expect(await refusal(feed.read())).toBe("ASP_RECORD_UNTRUSTED")
		expect(urls).toEqual([])
		await expect(feedOver([() => new Response(served())]).feed.read()).resolves.toEqual({
			everyMs: Number(((WINDOW - MARGIN) * 1000n) / 10n),
		})
	})
})
