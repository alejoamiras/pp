import { combineRoots, SPEND_WINDOW, serializeAspSnapshot } from "@pp/label-paths"
import type { Hex } from "viem"
import { describe, expect, it, onTestFinished, vi } from "vitest"

const { activePath, assessSpend, checkedSpend, liveSpendIo, readL1Root, windowLeft } = await import("./checked-transfer")
type SpendFacts = Parameters<typeof assessSpend>[0]

/** `aspLeaf(7n)`: a one-leaf list's root is its leaf, so the pool list holding label 7 has this root. */
const POOL = 0xf9cebf54307bbb3646866aa15d2cd6e961caea77048b87f4261b7636240254en
const ROOT = combineRoots(POOL, 12n)
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex
const ANCHOR_TIME = 1_700_000_000n
const ROOT_TIME = ANCHOR_TIME - 5_000n

const passing = (): SpendFacts => ({
	label: 7n,
	minSequence: 5n,
	post: { block: 100, blockHash: h(100) },
	anchor: { number: 120, hash: h(120), timestamp: ANCHOR_TIME },
	canonical: { anchor: h(120), post: h(100) },
	record: {
		sequence: 5n,
		root: ROOT,
		poolRoot: POOL,
		birthRoot: 12n,
		l1Block: 900n,
		rootTime: ROOT_TIME,
		priorRoot: 0n,
		poolSize: 1n,
		birthSize: 1n,
	},
	checkedAt: ANCHOR_TIME + SPEND_WINDOW - 400n,
	expiresAt: ANCHOR_TIME + SPEND_WINDOW,
	snapshot: { sequence: 5n, poolRoot: POOL, birthRoot: 12n, poolLeaves: [POOL], birthLeaves: [12n] },
	l1: { l1Block: 900n, l1BlockHash: h(900), latestRoot: POOL, timestamp: ROOT_TIME },
})

describe("a checked spend's checks at its anchor", () => {
	it("passes, reporting the window left and parity, when every check holds", () => {
		expect(assessSpend(passing())).toEqual({ failed: [], windowLeft: 400n, parity: { poolRoot: true, rootTime: true } })
		expect(assessSpend({ ...passing(), anchor: { ...passing().anchor, number: 100 } }).failed).toEqual([])
	})

	it("names exactly the check each disagreement breaks", () => {
		const cases: [string, (f: SpendFacts) => SpendFacts][] = [
			["anchor-height", (f) => ({ ...f, anchor: { ...f.anchor, number: 99 } })],
			["anchor-canonical", (f) => ({ ...f, canonical: { ...f.canonical, anchor: h(121) } })],
			["post-canonical", (f) => ({ ...f, canonical: { ...f.canonical, post: undefined } })],
			["sequence", (f) => ({ ...f, record: { ...f.record, sequence: 4n } })],
			["label", (f) => ({ ...f, label: 9n })],
			// A removal at the anchor retired the root the path proves against.
			[
				"live-root",
				(f) => ({ ...f, record: { ...f.record, poolRoot: 13n, root: combineRoots(13n, 12n) }, l1: { ...f.l1, latestRoot: 13n } }),
			],
			["pool-root", (f) => ({ ...f, l1: { ...f.l1, latestRoot: 10n } })],
			["pool-root", (f) => ({ ...f, l1: { ...f.l1, l1Block: 901n } })],
			["root-time", (f) => ({ ...f, l1: { ...f.l1, timestamp: f.l1.timestamp + 1n } })],
			["expiry", (f) => ({ ...f, expiresAt: f.expiresAt + 1n, checkedAt: f.checkedAt + 1n })],
		]
		for (const [check, perturb] of cases) expect([check, assessSpend(perturb(passing())).failed]).toEqual([check, [check]])
	})

	it("takes a path whose root the anchor's record keeps as its prior, at any age", () => {
		const f = passing()
		const added = { ...f.record, sequence: 6n, poolRoot: 13n, root: combineRoots(13n, 12n), priorRoot: ROOT, rootTime: 0n }
		expect(assessSpend({ ...f, record: added, l1: { ...f.l1, latestRoot: 13n, timestamp: 0n } }).failed).toEqual([])
	})

	it("requires some of the proven transaction's own window left when it sends", () => {
		expect(windowLeft(ANCHOR_TIME + SPEND_WINDOW, ANCHOR_TIME + SPEND_WINDOW)).toBe(0n)
		const at = (left: bigint) => assessSpend({ ...passing(), checkedAt: ANCHOR_TIME + SPEND_WINDOW - left }).failed
		expect([at(1n), at(0n), at(-1n)]).toEqual([[], ["window"], ["window"]])
		// An earlier bound in the same transaction is the one that counts.
		const early = { ...passing(), expiresAt: ANCHOR_TIME + 100n, checkedAt: ANCHOR_TIME + 100n }
		expect(assessSpend(early)).toMatchObject({ failed: ["window"], windowLeft: 0n })
	})
})

describe("the record's parity read", () => {
	it("reads the registry's root at the hash of the header at the record's L1 block", async () => {
		const calls: unknown[][] = []
		const l1 = {
			request: async ({ method, params }: { method: string; params: unknown[] }) => {
				calls.push([method, params])
				if (method === "eth_getBlockByNumber") return { hash: h(0xabc), timestamp: "0x10" }
				return h(42)
			},
		}
		const root = await readL1Root(l1 as never, "0x0000000000000000000000000000000000000013", 900n)
		expect(root).toEqual({ l1Block: 900n, l1BlockHash: h(0xabc), latestRoot: 42n, timestamp: 16n })
		expect(calls.map(([m, p]) => [m, (p as unknown[])[0] === "0x384" || (p as unknown[])[1]])).toEqual([
			["eth_getBlockByNumber", true],
			["eth_call", { blockHash: h(0xabc) }],
		])
		expect(calls[0]).toEqual(["eth_getBlockByNumber", ["0x384", false]])
		const headless = { request: async () => null }
		await expect(readL1Root(headless as never, "0x0000000000000000000000000000000000000013", 900n)).rejects.toMatchObject({
			errorClass: "RPC_EVIDENCE_MISSING",
		})
	})
})

describe("the live spend reads", () => {
	it("maps the tip's block, and reads the bot's snapshot by sequence: a 404 is none, any other failure BOT_SNAPSHOT", async () => {
		const asked: string[] = []
		const replies = [new Response("{}", { status: 404 }), new Response("{}", { status: 503 })]
		replies.push(new Response(serializeAspSnapshot(passing().snapshot)))
		vi.stubGlobal("fetch", async (url: string) => {
			asked.push(String(url))
			return replies.shift()
		})
		onTestFinished(() => {
			vi.unstubAllGlobals()
		})
		const block = { blockHash: { toString: () => h(7) }, header: { globalVariables: { timestamp: 99n } } }
		const io = (b?: unknown) =>
			liveSpendIo({ node: { getBlockNumber: async () => 7, getBlockData: async () => b }, botUrl: "http://bot.test" } as never)
		expect([await io(block).tip(), await io().tip(), await io().snapshot(5n)]).toEqual([
			{ number: 7, hash: h(7), timestamp: 99n },
			undefined,
			undefined,
		])
		await expect(io().snapshot(6n)).rejects.toMatchObject({ errorClass: "BOT_SNAPSHOT" })
		expect([await io().snapshot(5n), asked]).toEqual([
			passing().snapshot,
			["5", "6", "5"].map((n) => `http://bot.test/v1/snapshots/${n}`),
		])
		expect(await activePath({ tip: async () => undefined } as never, 7n)).toBeUndefined()
	})
})

describe("a checked spend's send", () => {
	it("measures the window on a tip read after every other fact, against the proven transaction's own expiry", async () => {
		const f = passing()
		const reads: string[] = []
		let now = ANCHOR_TIME
		const io = {
			async tip() {
				reads.push("tip")
				return { number: 130, hash: h(130), timestamp: now }
			},
			blockHash: async (n: number) => h(n),
			record: async () => f.record,
			snapshot: async () => f.snapshot,
			async l1Root() {
				reads.push("l1Root")
				// A slow Ethereum read spends the window.
				now = f.expiresAt
				return f.l1
			},
		}
		const proven = { anchor: f.anchor, tx: { data: { expirationTimestamp: f.expiresAt } } }
		const send = vi.fn()
		const onChecked = vi.fn()
		const r = { label: f.label, minSequence: f.minSequence, post: f.post }
		await expect(checkedSpend(io, r, { prove: async () => proven as never, send, onChecked })).rejects.toMatchObject({
			errorClass: "SPEND_CHECK",
		})
		expect([reads, send.mock.calls.length]).toEqual([["tip", "l1Root", "tip"], 0])
		expect(onChecked.mock.calls[0]?.[0].verdict).toMatchObject({ failed: ["window"], windowLeft: 0n })
	})
})
