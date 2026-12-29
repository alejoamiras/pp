import { parseSignedAspLists } from "@pp/bridge-core/asp-record"
import { aspLeaf, buildLeanImt, combineRoots, MAX_SUBTREE_DEPTH } from "@pp/bridge-spec"
import { MAX_OBSERVATION_LAG, parseAspSnapshot, type RootRecord } from "@pp/label-paths"
import { describe, expect, it, vi } from "vitest"
import type { L1Block, PostArgs } from "./decide"
import { NO_BIRTHS } from "./births/reader"
import { fixed } from "./error-text"
import { type Ports, Poster } from "./loop"
import { RecordSigner, type SignedRecord } from "./record-signer"
import { LatestRecord, MAX_HELD_PER_SEQUENCE, respond, SnapshotBook } from "./server"
import { EMPTY_RECORD, recordAfter } from "../test/fake-registry"

const SELF = 0xb07n
const set1 = [1n, 2n].map(aspLeaf)
const set2 = [1n, 2n, 3n].map(aspLeaf)
const set3 = [1n, 2n, 3n, 4n].map(aspLeaf)
const root = (l: bigint[]) => buildLeanImt(l).root

function chain() {
	const s = {
		record: { ...EMPTY_RECORD },
		aztecTime: 1_000n,
		l1: { number: 10n, hash: "0x0a", timestamp: 900n } as L1Block,
		chainRoot: root(set1),
		aspLeaves: set1,
		poster: SELF,
		/** What the root endpoint answers when set; otherwise the root of the served leaves. */
		apiRoot: undefined as bigint | undefined,
		/** What the node names as the block that carried the tip's checkpoint; otherwise the selected block. */
		ceiling: undefined as bigint | undefined,
		roots: 0,
		fetches: 0,
		logs: [] as string[],
	}
	const ports: Ports = {
		tip: async () => ({ number: 1, hash: "0x01", time: s.aztecTime, checkpoint: { number: 1, hash: "0x01" } }),
		record: async () => s.record,
		poster: async () => s.poster,
		selectL1: async () => s.l1,
		l1PublishBlock: async () => s.ceiling ?? s.l1.number,
		aspRootAt: async () => s.chainRoot,
		aspRoot: async () => {
			s.roots++
			return s.apiRoot ?? root(s.aspLeaves)
		},
		aspLeaves: async () => {
			s.fetches++
			return s.aspLeaves
		},
		birthLeaves: async () => ({ leaves: [], counts: NO_BIRTHS }),
		// The registry's rule: a post must take the sequence after the record it lands on.
		post: async (a: PostArgs, sent: () => void) => {
			if (a.sequence !== s.record.sequence + 1n) throw new Error("sequence not next")
			sent()
			s.record = recordAfter(s.record, a)
			return { inclusionTime: s.aztecTime + 72n }
		},
		log: (event) => s.logs.push(event),
	}
	/** `set_poster(next)`: the poster and the cleared record, at the next sequence, in one step. */
	const reset = (next = s.poster) => {
		s.record = { ...EMPTY_RECORD, sequence: s.record.sequence + 1n }
		s.poster = next
	}
	/** Ethereum's root and the served leaves move, with a newer block and 30 s more of Aztec time. */
	const advance = (chainRoot: bigint, served: bigint[]) => {
		s.chainRoot = chainRoot
		s.aspLeaves = served
		s.aztecTime += 30n
		s.l1 = { number: s.l1.number + 1n, hash: `0x${(s.l1.number + 1n).toString(16)}`, timestamp: s.aztecTime - 100n }
	}
	return { s, ports, reset, advance }
}

describe("a tick", () => {
	it("posts only leaves that hash to the chain's root, keeps them in memory, and serves what it posted", async () => {
		const { s, ports, reset } = chain()
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n })

		expect((await bot.tick()).post).toBe(true)
		expect(s.record).toMatchObject({ sequence: 1n, poolRoot: root(set1), l1Block: 10n, rootTime: 900n })
		expect(parseAspSnapshot(JSON.parse(book.body("latest")!)).poolLeaves).toEqual(set1)

		// No record ages out: unchanged lists post only when asked, at a newer block.
		expect(await bot.tick()).toEqual({ post: false, reason: "unchanged" })
		s.aztecTime += 300n
		s.l1 = { number: 30n, hash: "0x0b", timestamp: 1_150n }
		expect(await bot.tick()).toEqual({ post: false, reason: "unchanged" })
		expect((await bot.tick(true)).post).toBe(true)
		expect(s.fetches).toBe(1)

		// Ethereum moved to a root whose leaves the ASP no longer serves: nothing is sent.
		s.chainRoot = root(set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_root_mismatch" })
		s.aspLeaves = set2
		expect((await bot.tick()).post).toBe(true)
		expect(book.body(3n)).toBeDefined()

		// A fresh process serves the record it finds current once the ASP's leaves rebuild its root.
		const fresh = new SnapshotBook()
		expect(await new Poster(ports, fresh, { self: SELF, inclusionMarginSec: 144n }).tick()).toEqual({
			post: false,
			reason: "unchanged",
		})
		expect(parseAspSnapshot(JSON.parse(fresh.body("latest")!)).sequence).toBe(3n)

		// `set_poster` clears the record; the old poster must stop serving `/latest` at once.
		reset(0xdeadn)
		expect(await bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect(book.body("latest")).toBeUndefined()
		ports.selectL1 = async () => {
			throw new Error("anvil down")
		}
		reset(SELF)
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		// The fresh process logs once that it holds no body for the record, until its tick rebuilds it.
		expect(s.logs).toEqual(["posted", "posted", "asp_root_mismatch", "posted", "record_unheld", "not_poster", "tick_failed"])
	})

	it("serves the newest body of a root that is the record's or the live prior, and drops a retired one at once", async () => {
		const { s, ports, advance } = chain()
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n })
		const bodies = () => [1n, 2n, 3n].map((n) => Boolean(book.body(n)))
		expect((await bot.tick()).post).toBe(true)
		advance(s.chainRoot, s.aspLeaves)
		expect((await bot.tick(true)).post).toBe(true)
		// An addition keeps the record's root as the prior: of the two sequences that posted it, the newer stays.
		advance(root(set2), set2)
		expect((await bot.tick()).post).toBe(true)
		expect(s.record.priorRoot).toBe(combineRoots(root(set1), 0n))
		await bot.tick()
		expect(bodies()).toEqual([false, true, true])
		// A removal retires it. Its send cannot read the landed record, so the next tick prunes, before its poster read fails.
		const dropped = [1n, 3n].map(aspLeaf)
		advance(root(dropped), dropped)
		const record = ports.record
		let reads = 0
		ports.record = async (at) => {
			if (s.record.sequence === 4n && reads++ === 0) throw new Error("node down")
			return record(at)
		}
		expect((await bot.tick()).post).toBe(true)
		expect([s.record.priorRoot, ...bodies()]).toEqual([0n, false, true, true])
		ports.poster = async () => {
			throw new Error("node down")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		expect([...bodies(), Boolean(book.body("latest"))]).toEqual([false, false, false, true])
	})

	it("drops the bodies a removal retires as soon as its send reads the landed record", async () => {
		const { s, ports, advance } = chain()
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n })
		expect((await bot.tick()).post).toBe(true)
		advance(root(set2), set2)
		expect((await bot.tick()).post).toBe(true)
		const dropped = [1n, 3n].map(aspLeaf)
		advance(root(dropped), dropped)
		expect((await bot.tick()).post).toBe(true)
		expect([1n, 2n, 3n].map((n) => Boolean(book.body(n)))).toEqual([false, false, true])
	})

	it("halts, serving nothing, when a posted root comes with a list of another length, until the feed is fixed", async () => {
		const { s, ports } = chain()
		expect((await new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n }).tick()).post).toBe(true)
		expect(s.record).toMatchObject({ poolRoot: root(set1), poolSize: 2n, birthSize: 0n })
		const fields: Record<string, unknown>[] = []
		ports.log = (event, f) => {
			s.logs.push(event)
			fields.push(f ?? {})
		}
		// After a restart the feed serves the root itself as the whole list: it builds to the same root.
		s.aspLeaves = [root(set1)]
		s.aztecTime += 300n
		s.l1 = { number: 30n, hash: "0x0b", timestamp: 1_150n }
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n })
		expect(await bot.tick(true)).toEqual({ post: false, reason: "size_mismatch" })
		expect(s.record.sequence).toBe(1n)
		expect(book.body("latest")).toBeUndefined()
		expect(fields.at(-1)).toMatchObject({ list: "pool", root: root(set1), postedSize: 2n, size: 1 })
		expect(fields.at(-1)?.next).toContain("set_poster")
		// The repaired feed is fetched again on the next tick, with no restart.
		s.aspLeaves = set1
		const fetches = s.fetches
		expect((await bot.tick(true)).post).toBe(true)
		expect(s.fetches).toBe(fetches + 1)
		expect(parseAspSnapshot(JSON.parse(book.body("latest")!)).poolLeaves).toEqual(set1)

		// The birth list is held to its posted length too.
		const births = [7n, 9n].map(aspLeaf)
		ports.birthLeaves = async () => ({ leaves: [...births], counts: NO_BIRTHS })
		s.aztecTime += 300n
		expect((await bot.tick()).post).toBe(true)
		expect(s.record.birthSize).toBe(2n)
		s.record = { ...s.record, birthSize: 3n }
		expect(await bot.tick()).toEqual({ post: false, reason: "size_mismatch" })
		expect(fields.at(-1)).toMatchObject({ list: "birth", postedSize: 3n, size: 2 })
	})

	it("fetches the feed again after a reset instead of reposting a list it cached before", async () => {
		const { s, ports, reset } = chain()
		// The feed lied when the bot posted: the root itself as the whole list.
		s.aspLeaves = [root(set1)]
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n })
		expect((await bot.tick()).post).toBe(true)
		expect(s.record.poolSize).toBe(1n)
		// The feed is fixed, then the admin's set_poster clears the record.
		s.aspLeaves = set1
		reset()
		s.aztecTime += 300n
		s.l1 = { number: 30n, hash: "0x0b", timestamp: 1_150n }
		expect((await bot.tick()).post).toBe(true)
		expect(s.record).toMatchObject({ sequence: 3n, poolRoot: root(set1), poolSize: 2n })
		expect(s.fetches).toBe(2)
	})

	it("fetches again after a reset that follows a post which landed but whose send failed, and drops the body the reset voided", async () => {
		const { s, ports, reset } = chain()
		s.aspLeaves = [root(set1)]
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n })
		const post = ports.post
		ports.post = async (a, sent) => {
			await post(a, sent)
			throw new Error("no inclusion block")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		expect(s.record).toMatchObject({ sequence: 1n, poolSize: 1n })
		ports.post = post
		// The feed is fixed, and the admin resets the record that post left before the bot reads it again.
		s.aspLeaves = set1
		reset()
		s.aztecTime += 300n
		s.l1 = { number: 30n, hash: "0x0b", timestamp: 1_150n }
		expect((await bot.tick()).post).toBe(true)
		expect([s.record.sequence, s.record.poolSize, s.fetches]).toEqual([3n, 2n, 2])
		// `set_poster` cleared both roots, so no spend proves against that post's lists any more.
		expect(book.body(1n)).toBeUndefined()
	})

	it("stops serving a post that lost to a reset, and posts the sequence after the clear", async () => {
		const { s, ports, reset } = chain()
		const errors: unknown[] = []
		ports.log = (event, f) => {
			s.logs.push(event)
			if (event === "tick_failed") errors.push(f?.error)
		}
		let t = 0
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n, aspFloorMs: 300_000, now: () => t })
		expect((await bot.tick()).post).toBe(true)
		// A new root, and the admin re-sets the same poster while the bot's post of 2 is in flight.
		s.chainRoot = root(set2)
		s.aspLeaves = set2
		s.aztecTime += 300n
		s.l1 = { number: 30n, hash: "0x0b", timestamp: 1_150n }
		const send = ports.post
		ports.post = async (a, sent) => {
			// Sent, then fenced by the reset before it lands.
			sent()
			reset()
			return send(a, () => {})
		}
		t = 300_000
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		expect([errors, s.record.sequence, s.record.poolRoot]).toEqual([["client Error"], 2n, 0n])
		const status = (n: string) => respond("GET", `/v1/snapshots/${n}`, book).status
		// Until the bot reads the clear, it still holds the body its fenced post would have named.
		expect(status("2")).toBe(200)
		ports.post = send
		// Inside the floor, so no recovery post hides what reading the clear leaves served.
		t = 300_030
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_deferred" })
		// The clear voided both roots, so the last post's body goes too.
		expect(["latest", "2", "1"].map(status)).toEqual([404, 404, 404])
		t = 600_000
		expect((await bot.tick()).post).toBe(true)
		expect([s.record.sequence, s.record.poolRoot, s.fetches]).toEqual([3n, root(set2), 3])
		expect(parseAspSnapshot(JSON.parse(book.body("latest")!)).sequence).toBe(3n)
	})

	it("asks the API at most once per floor, failures included, downloads only on a new API root, and never starves a reset", async () => {
		const { s, ports, reset } = chain()
		const fields: Record<string, unknown>[] = []
		ports.log = (event, f) => {
			s.logs.push(event)
			fields.push(f ?? {})
		}
		let t = 0
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n, aspFloorMs: 300_000, now: () => t })
		const at = async (ms: number) => {
			t = ms
			return bot.tick()
		}
		const step = (n: bigint) => {
			s.aztecTime += 300n
			s.l1 = { number: s.l1.number + n, hash: `0x${(s.l1.number + n).toString(16)}`, timestamp: s.aztecTime - 100n }
		}
		expect((await at(0)).post).toBe(true)
		const latest = book.body("latest")

		// A new root inside the floor waits; a mismatch waits a whole floor more; neither posts nor moves /latest.
		// The API's root is still the held set's, so the mismatch downloads nothing.
		s.chainRoot = root(set2)
		step(1n)
		expect(await at(1)).toEqual({ post: false, reason: "asp_deferred" })
		expect(await at(300_000)).toEqual({ post: false, reason: "asp_root_mismatch" })
		expect(fields.at(-1)).toMatchObject({ chainRoot: root(set2), aspRoot: root(set1), apiRoot: root(set1), fetched: false })
		expect(fields.at(-1)?.why).toContain("do not hash")
		expect(fields.at(-1)?.next).toContain("request floor")
		for (const ms of [300_001, 599_999]) expect(await at(ms)).toEqual({ post: false, reason: "asp_deferred" })
		expect([s.roots, s.fetches, s.record.sequence, book.body("latest")]).toEqual([2, 1, 1n, latest])
		s.aspLeaves = set2
		expect((await at(600_000)).post).toBe(true)
		expect([s.roots, s.fetches]).toEqual([3, 2])

		// An attempt that fails uses the allowance too.
		const aspRoot = ports.aspRoot
		ports.aspRoot = async () => {
			s.roots++
			throw new Error("HTTP 503")
		}
		s.chainRoot = root(set1)
		step(1n)
		expect(await at(900_000)).toEqual({ post: false, reason: "error" })
		expect(await at(900_001)).toEqual({ post: false, reason: "asp_deferred" })
		ports.aspRoot = aspRoot
		s.aspLeaves = set1
		expect((await at(1_200_000)).post).toBe(true)
		expect([s.roots, s.fetches]).toEqual([5, 3])

		// A reset downloads again once; when its post fails, a retry at the same clear reuses that list.
		reset()
		step(1n)
		const post = ports.post
		const attempts: bigint[] = []
		ports.post = async (a) => {
			attempts.push(a.sequence)
			throw new Error("send failed")
		}
		expect(await at(1_500_000)).toEqual({ post: false, reason: "error" })
		expect(await at(1_500_030)).toEqual({ post: false, reason: "error" })
		expect([attempts, s.fetches]).toEqual([[5n, 5n], 4])
		// A second reset with no post between drops the list fetched since the first, within the floor.
		reset()
		ports.post = post
		expect(await at(1_500_060)).toEqual({ post: false, reason: "asp_deferred" })
		expect((await at(1_800_000)).post).toBe(true)
		expect([s.fetches, s.record.sequence]).toEqual([5, 6n])

		// A size mismatch drops the list although the API's root is unchanged, and downloads again only past the floor.
		s.record = { ...s.record, poolSize: 9n }
		expect(await at(1_800_030)).toEqual({ post: false, reason: "size_mismatch" })
		expect(await at(1_800_060)).toEqual({ post: false, reason: "asp_deferred" })
		expect(await at(2_100_000)).toEqual({ post: false, reason: "size_mismatch" })
		expect(s.fetches).toBe(6)
	})

	it("never posts a set it holds once the API's root has moved on", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n })
		expect((await bot.tick()).post).toBe(true)
		// The API moves to set2 while the chain's root is one it never served: set2 is downloaded and held.
		advance(root([5n].map(aspLeaf)), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_root_mismatch" })
		// The chain reaches set2's root after the API moved on to set3: the held set2 is not the API's current set.
		advance(root(set2), set3)
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_root_mismatch" })
		advance(root(set3), set3)
		expect((await bot.tick()).post).toBe(true)
		expect([s.record.poolRoot, s.fetches]).toEqual([root(set3), 3])
	})

	it("posts a held set the root endpoint still names, with no download, although the leaves endpoint moved on", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n })
		expect((await bot.tick()).post).toBe(true)
		advance(root([5n].map(aspLeaf)), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_root_mismatch" })
		// The root endpoint still answers set2's root while the leaves endpoint serves set3; the selected block reaches set2.
		s.apiRoot = root(set2)
		advance(root(set2), set3)
		const fetches = s.fetches
		expect((await bot.tick()).post).toBe(true)
		expect([s.record.poolRoot, s.record.poolSize, s.fetches]).toEqual([root(set2), 3n, fetches])
	})

	it("serves a post's sequence while the post awaits its checkpoint, and moves /latest only after it", async () => {
		const { s, ports } = chain()
		const book = new SnapshotBook()
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n })
		expect((await bot.tick()).post).toBe(true)
		s.aztecTime += 300n
		s.l1 = { number: 30n, hash: "0x0b", timestamp: 1_150n }
		const send = ports.post
		const sequenceOf = (body: string | undefined) => body && parseAspSnapshot(JSON.parse(body)).sequence
		const { promise: landed, resolve: land } = Promise.withResolvers<void>()
		const { promise: checkpointed, resolve: checkpoint } = Promise.withResolvers<void>()
		// The post lands at once; its checkpoint waits until the test releases it.
		ports.post = async (a, sent) => {
			const done = await send(a, sent)
			land()
			await checkpointed
			return done
		}
		const tick = bot.tick(true)
		await landed
		expect([sequenceOf(book.body(2n)), sequenceOf(book.body("latest"))]).toEqual([2n, 1n])
		checkpoint()
		expect((await tick).post).toBe(true)
		expect(sequenceOf(book.body("latest"))).toBe(2n)
	})
})

describe("the 11-28 burst on a fake clock", () => {
	const at = (hms: string) => Date.parse(`2026-11-28T${hms}Z`) / 1000
	const hms = (t: number) => new Date(t * 1000).toISOString().slice(11, 19)
	// The pool1 operator's root updates that day; the API serves the newest from the second it lands.
	const UPDATES = ["10:15:36", "10:19:24", "10:28:12", "10:29:24", "10:37:00", "10:38:12", "10:41:00", "10:41:12"].map(at)
	// The selected `latest` block's age: the checkpointed Aztec tip's time trails the wall clock by up to two 72 s slots.
	const LAG = 144
	// sets[k] is current from the k-th update on; each update approves one more leaf.
	const setsOf = (updates: number[]) => [
		set2,
		...updates.map((_, i) => [...set2, ...Array.from({ length: i + 1 }, (_, j) => aspLeaf(100n + BigInt(j)))]),
	]
	const R = setsOf(UPDATES).map(root)

	/** Ticks every 30 s from 10:09 to 11:05; `maxAge` is the largest age of the record's Ethereum read at a tick. */
	async function burst(listCadenceSec = 0n, updates = UPDATES) {
		const sets = setsOf(updates)
		const setAt = (t: number) => sets[updates.filter((u) => u <= t).length] as bigint[]
		let t = at("10:09:00")
		let record: RootRecord = { ...EMPTY_RECORD }
		const requests: { kind: "root" | "leaves"; at: string; root: bigint }[] = []
		const posts: { at: string; poolRoot: bigint; rootTime: string; apiRoot: bigint }[] = []
		const landed: { at: number; rootTime: number }[] = []
		const broken: string[] = []
		const ports: Ports = {
			tip: async () => ({ number: t, hash: "0x01", time: BigInt(t), checkpoint: { number: t, hash: "0x01" } }),
			record: async () => record,
			poster: async () => SELF,
			selectL1: async () => ({ number: BigInt(t - LAG), hash: `0x${(t - LAG).toString(16)}`, timestamp: BigInt(t - LAG) }),
			l1PublishBlock: async () => BigInt(t - LAG),
			aspRootAt: async (e) => root(setAt(Number(e.timestamp))),
			aspRoot: async () => {
				requests.push({ kind: "root", at: hms(t), root: root(setAt(t)) })
				return root(setAt(t))
			},
			aspLeaves: async () => {
				requests.push({ kind: "leaves", at: hms(t), root: root(setAt(t)) })
				return setAt(t)
			},
			birthLeaves: async () => ({ leaves: [], counts: NO_BIRTHS }),
			// The registry's rules, and the Ethereum root at the posted block, which the bot must never misstate.
			post: async (a: PostArgs, sent: () => void) => {
				sent()
				const inclusion = BigInt(t) + 72n
				if (a.poolRoot !== root(setAt(Number(a.rootTime)))) broken.push(`${hms(t)}: root not the block's`)
				if (a.l1Block < record.l1Block || a.rootTime < record.rootTime) broken.push(`${hms(t)}: regressed`)
				if (inclusion - a.rootTime > MAX_OBSERVATION_LAG) broken.push(`${hms(t)}: lag`)
				record = recordAfter(record, a)
				landed.push({ at: Number(inclusion), rootTime: Number(a.rootTime) })
				posts.push({ at: hms(t), poolRoot: a.poolRoot, rootTime: hms(Number(a.rootTime)), apiRoot: root(setAt(t)) })
				return { inclusionTime: inclusion }
			},
			log: () => {},
		}
		const bot = new Poster(ports, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 300n,
			aspFloorMs: 300_000,
			now: () => t * 1000,
			listCadenceSec,
		})
		// The age a client sees: of the newest post landed by then, 72 s after its send.
		let maxAge = 0
		for (; t <= at("11:05:00"); t += 30) {
			await bot.tick()
			const seen = landed.filter((l) => l.at <= t).at(-1)
			if (seen) maxAge = Math.max(maxAge, t - seen.rootTime)
		}
		const firsts = posts.filter((p, i) => i === 0 || p.poolRoot !== posts[i - 1]?.poolRoot)
		return { requests, posts, firsts, maxAge, broken }
	}

	it("downloads once per new API root, asks at most once per floor, and posts a new root only when the API serves it", async () => {
		const { requests, firsts } = await burst()
		const leaves = requests.filter((r) => r.kind === "leaves")
		// R1 and R2 reach the selected block within the floor of a matched tick's ask (10:14, 10:19) that named the
		// root before them: each downloads on its first tick, asking nothing more. R3 (10:31) finds the API already at
		// R4, which posts at the next ask; R5 (10:39:30) finds it at R6, and R8 posts at the next ask.
		expect(leaves).toEqual([
			{ kind: "leaves", at: "10:09:00", root: R[0] },
			{ kind: "leaves", at: "10:18:00", root: R[1] },
			{ kind: "leaves", at: "10:22:00", root: R[2] },
			{ kind: "leaves", at: "10:31:00", root: R[4] },
			{ kind: "leaves", at: "10:39:30", root: R[6] },
			{ kind: "leaves", at: "10:44:00", root: R[8] },
		])
		// Asks keep one 5-minute grid, matched ticks included.
		const asks = requests.filter((r) => r.kind === "root").map((r) => r.at)
		expect(asks).toEqual(Array.from({ length: 12 }, (_, i) => hms(at("10:09:00") + i * 300)))
		expect(firsts).toEqual([
			{ at: "10:09:00", poolRoot: R[0], rootTime: "10:06:36", apiRoot: R[0] },
			{ at: "10:18:00", poolRoot: R[1], rootTime: "10:15:36", apiRoot: R[1] },
			{ at: "10:22:00", poolRoot: R[2], rootTime: "10:19:36", apiRoot: R[2] },
			{ at: "10:34:00", poolRoot: R[4], rootTime: "10:31:36", apiRoot: R[4] },
			{ at: "10:44:00", poolRoot: R[8], rootTime: "10:41:36", apiRoot: R[8] },
		])
	})

	it("in a burst, posts list changes at most once per cadence, and never leaves a list stale that posting each at once would not", async () => {
		const every = (step: number) => Array.from({ length: Math.floor(1560 / step) + 1 }, (_, i) => at("10:15:00") + i * step)
		// Every 250 s, a held change falls due when the selected block no longer holds it, and posts at the block it
		// matched.
		for (const [updates, cadence] of [
			[UPDATES, 600],
			[every(160), 600],
			[every(250), 600],
			[every(190), 900],
		] as const) {
			const once = await burst(0n, updates)
			const held = await burst(BigInt(cadence), updates)
			expect([...once.broken, ...held.broken]).toEqual([])
			// The held bot posts at least twice and ends on the API's last root, so the checks below have posts to judge.
			const last = root(setsOf(updates).at(-1) as bigint[])
			expect([held.firsts.length >= 2, held.posts.at(-1)?.poolRoot, once.posts.at(-1)?.poolRoot]).toEqual([true, last, last])
			expect(held.maxAge).toBeLessThanOrEqual(once.maxAge + cadence)
			// No age releases a hold, so change posts are at least a cadence apart.
			const times = held.firsts.map((p) => at(p.at))
			for (let i = 1; i < times.length; i++) expect((times[i] as number) - (times[i - 1] as number)).toBeGreaterThanOrEqual(cadence)
		}
	})
})

describe("a tick, edges", () => {
	const poster = (ports: Ports, book = new SnapshotBook()) => new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n })

	it("halts without an Ethereum block at Aztec's time, and on an empty set", async () => {
		const { ports } = chain()
		expect(await poster({ ...ports, selectL1: async () => null }).tick()).toEqual({ post: false, reason: "no_l1_block" })
		expect(await poster({ ...ports, aspRootAt: async () => null }).tick()).toEqual({ post: false, reason: "empty_set" })
	})

	it("logs a tick that fails after the stop as abandoned, by its step and fixed words, and one that failed before it as failed", async () => {
		const { ports } = chain()
		const lines: Record<string, unknown>[] = []
		let stopping = false
		let record = ports.record
		const p: Ports = { ...ports, record: (at) => record(at), log: (event, f) => lines.push({ event, ...f }) }
		const bot = new Poster(p, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			stopping: () => stopping,
		})
		const client = new Error("fetch https://user:key@node.example/ failed", { cause: { code: -32603 } })
		// The stop first, then the failure it causes: the wallet under the tick has stopped.
		record = async () => {
			stopping = true
			throw client
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		// The failure first, then the stop: the line was written as the failure surfaced.
		stopping = false
		record = async () => Promise.reject(client)
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		stopping = true
		expect(lines.map((l) => [l.event, l.step, l.error])).toEqual([
			["tick_abandoned", "record", "client Error, code -32603"],
			["tick_failed", "record", "client Error, code -32603"],
		])
	})

	it("names a failure by the stop as it first surfaced, before the ask that follows a decision, and asks nothing once stopped", async () => {
		const { ports } = chain()
		const lines: Record<string, unknown>[] = []
		let stopping = false
		let asks = 0
		let births = ports.birthLeaves
		let aspRoot = ports.aspRoot
		const p: Ports = {
			...ports,
			birthLeaves: (tip) => births(tip),
			aspRoot: () => {
				asks++
				return aspRoot()
			},
			log: (event, f) => lines.push({ event, ...f }),
		}
		const bot = new Poster(p, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, stopping: () => stopping })
		expect((await bot.tick()).post).toBe(true)
		births = async () => Promise.reject(new Error("births read failed"))
		// The read fails before the stop, which comes while the matched set's ask is in flight.
		const before = asks
		const ask = aspRoot
		aspRoot = async () => {
			stopping = true
			return ask()
		}
		await bot.tick()
		expect(asks).toBe(before + 1)
		// Stopped already when the read fails: no ask starts.
		await bot.tick()
		expect(asks).toBe(before + 1)
		expect(lines.filter((l) => String(l.event).startsWith("tick_")).map((l) => [l.event, l.step])).toEqual([
			["tick_failed", "births"],
			["tick_abandoned", "births"],
		])
	})

	it("logs a failed tick, and a birth scan that failed, whose rejection is not an Error", async () => {
		const { ports } = chain()
		const lines: Record<string, unknown>[] = []
		const unprintable = Object.create(null)
		const log = (event: string, f?: Record<string, unknown>) => lines.push({ event, ...f })
		const failing = async () => Promise.reject(unprintable)
		expect(await poster({ ...ports, tip: failing, log }).tick()).toEqual({ post: false, reason: "error" })
		const pending = async () => ({ leaves: null, counts: { ...NO_BIRTHS, pending: 1 }, error: unprintable })
		expect(await poster({ ...ports, birthLeaves: pending, log }).tick()).toEqual({ post: false, reason: "births_pending" })
		// Pending reads with no failure among them carry no error at all.
		const waiting = async () => ({ leaves: null, counts: { ...NO_BIRTHS, pending: 1 } })
		expect(await poster({ ...ports, birthLeaves: waiting, log }).tick()).toEqual({ post: false, reason: "births_pending" })
		expect(lines.filter((l) => l.event !== "tick").map((l) => [l.event, l.error])).toEqual([
			["tick_failed", "a rejection that is not an Error"],
			["births_pending", "a rejection that is not an Error"],
			["births_pending", undefined],
		])
		expect("error" in (lines.at(-1) ?? {})).toBe(false)
	})

	it("logs a client's error by its class and code alone, never its text, which can name the endpoint and echo the answer", async () => {
		const { ports } = chain()
		const lines: Record<string, unknown>[] = []
		const log = (event: string, f?: Record<string, unknown>) => lines.push({ event, ...f })
		const leak = "https://node.example/v1?key=secret"
		// As the Aztec node client builds a failed call's error.
		const client = new Error(`Error 500 from server ${leak}: {"echo":"body"}`, { cause: { code: -32702, message: leak } })
		await poster({ ...ports, tip: async () => Promise.reject(client), log }).tick()
		const pending = async () => ({ leaves: null, counts: { ...NO_BIRTHS, pending: 1 }, error: new TypeError(`fetch ${leak} failed`) })
		await poster({ ...ports, birthLeaves: pending, log }).tick()
		// The bot's own errors, and the record reader's, are fixed words and logged whole.
		const own = fixed(new Error("node_getBlockData: no block for 0x07"))
		await poster({ ...ports, record: async () => Promise.reject(own), log }).tick()
		expect(lines.filter((l) => l.error !== undefined).map((l) => [l.event, l.error])).toEqual([
			["tick_failed", "client Error, code -32702"],
			["births_pending", "client TypeError"],
			["tick_failed", "node_getBlockData: no block for 0x07"],
		])
		expect(JSON.stringify(lines, (_, v) => (typeof v === "bigint" ? `${v}` : v))).not.toContain("node.example")
	})

	it("names the step a failed tick stopped at", async () => {
		const steps: [keyof Ports, string][] = [
			["tip", "tip"],
			["record", "record"],
			["poster", "poster"],
			["l1PublishBlock", "l1Ceiling"],
			["selectL1", "l1Block"],
			["aspRootAt", "aspRootAt"],
			["aspRoot", "aspApi"],
			["aspLeaves", "aspApi"],
			["birthLeaves", "births"],
			["post", "post"],
		]
		for (const [port, step] of steps) {
			const { ports } = chain()
			const lines: Record<string, unknown>[] = []
			const failing = async () => {
				throw new Error("socket closed")
			}
			const bot = poster({ ...ports, [port]: failing, log: (event, f) => lines.push({ event, ...f }) })
			expect(await bot.tick(), port).toEqual({ post: false, reason: "error" })
			expect(
				lines.find((l) => l.event === "tick_failed"),
				port,
			).toMatchObject({ step, error: "client Error" })
		}
	})

	it("builds the birth root over the birth leaves sorted ascending", async () => {
		const { s, ports } = chain()
		const births = [7n, 3n, 9n, 1n, 8n, 2n, 10n, 5n, 4n, 6n]
		await poster({ ...ports, birthLeaves: async () => ({ leaves: [...births], counts: NO_BIRTHS }) }).tick()
		expect([s.record.sequence, s.record.birthRoot]).toEqual([1n, root([...births].sort((a, b) => (a < b ? -1 : 1)))])
	})

	it("logs a skip reason other than unchanged, and the age of a post", async () => {
		const { s, ports, advance } = chain()
		const fields: Record<string, unknown>[] = []
		const bot = poster({
			...ports,
			log: (event, f) => {
				s.logs.push(event)
				fields.push({ event, ...f })
			},
		})
		await bot.tick()
		expect(fields.find((f) => f.event === "posted")?.age).toBe(172n)
		advance(root(set1), set1)
		expect(await bot.tick()).toEqual({ post: false, reason: "unchanged" })
		expect(s.record.sequence).toBe(1n)
		advance(root(set2), set2)
		s.l1 = { ...s.l1, timestamp: s.aztecTime + 1n }
		expect(await bot.tick()).toEqual({ post: false, reason: "root_time_in_future" })
		expect([s.logs.includes("root_time_in_future"), s.logs.includes("unchanged")]).toEqual([true, false])
	})

	it("logs a thrown non-Error in fixed words, and never holds a list whose posted root is 0 to a length", async () => {
		const { s, ports } = chain()
		const errors: unknown[] = []
		const log: Ports["log"] = (event, f) => {
			if (event === "tick_failed") errors.push(f?.error)
		}
		const failing = async () => {
			throw "anvil down"
		}
		expect(await poster({ ...ports, log, selectL1: failing }).tick()).toEqual({ post: false, reason: "error" })
		expect(errors).toEqual(["a rejection that is not an Error"])
		s.record = { ...s.record, birthSize: 3n }
		expect(await poster(ports).tick()).not.toMatchObject({ reason: "size_mismatch" })
	})

	it("holds list changes for the cadence on chain time, logs the hold once, and posts them all in one post", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		advance(root(set3), set3)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		expect(s.logs.filter((l) => l === "list_held")).toHaveLength(1)
		s.aztecTime = 1_000n + 599n
		expect((await bot.tick()).post).toBe(false)
		s.aztecTime = 1_000n + 600n
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 2n, poolRoot: root(set3), poolSize: 4n } })
	})

	it("with a cadence, posts at once a change that drops a leaf from either list the record holds, and holds one that only adds", async () => {
		const { advance, ports } = chain()
		let births = [aspLeaf(7n), aspLeaf(8n)]
		const withBirths = { ...ports, birthLeaves: async () => ({ leaves: [...births], counts: NO_BIRTHS }) }
		const bot = new Poster(withBirths, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		// The ASP drops label 2 while the addition waits: the matched set goes out at once.
		const revoked = [1n, 3n].map(aspLeaf)
		advance(root(revoked), revoked)
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 2n, poolRoot: root(revoked) } })
		// So does a birth no longer approved, and a leaf replaced at the same length.
		births = [aspLeaf(7n)]
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 3n, birthSize: 1n } })
		const swapped = [1n, 4n].map(aspLeaf)
		advance(root(swapped), swapped)
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 4n, poolRoot: root(swapped) } })
		// The same leaves in another order are another root but no removal.
		const reordered = [...swapped].reverse()
		advance(root(reordered), reordered)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		births = [aspLeaf(7n), aspLeaf(9n)]
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
	})

	it("with a cadence, reads a removal against the lists of a change post whose send failed but which landed", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		// Inside the cadence, a removal goes out and lands, but its wait throws.
		const landed = [1n, 5n].map(aspLeaf)
		advance(root(landed), landed)
		const post = ports.post
		ports.post = async (a, sent) => {
			await post(a, sent)
			throw new Error("inclusion block unreadable")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		ports.post = post
		expect(s.record.poolRoot).toBe(root(landed))
		// Label 5 is only in the landed lists: dropping it is a removal only against them.
		const after = [1n].map(aspLeaf)
		advance(root(after), after)
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 3n, poolRoot: root(after) } })
	})

	it("with a cadence, tells two sends at one sequence apart by their lengths, as a collapsed list has the honest one's root", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		const post = ports.post
		// The feed serves set2 collapsed to its root, which drops both labels: it goes out at once and times out.
		advance(root(set2), [root(set2)])
		ports.post = async (_a, sent) => {
			sent()
			throw new Error("post_root: timed out")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		// Through another set, which only adds, and back, the honest set2 goes out at the same sequence, lands, and
		// its wait throws.
		advance(root(set3), set3)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		advance(root(set2), set2)
		s.aztecTime = 1_600n
		ports.post = async (a, sent) => {
			await post(a, sent)
			throw new Error("inclusion block unreadable")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		ports.post = post
		expect(s.record).toMatchObject({ sequence: 2n, poolRoot: root(set2), poolSize: 3n })
		// Against the honest list, set3 only adds: it waits for the cadence the landed send started.
		advance(root(set3), set3)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
	})

	it("with a cadence, posts a removal it matched at that block while a later attempt waits for its floor", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			listCadenceSec: 900n,
			aspFloorMs: 300_000,
			now: () => Number(s.aztecTime) * 1000,
		})
		expect((await bot.tick()).post).toBe(true)
		const revoked = [1n].map(aspLeaf)
		advance(root(revoked), revoked)
		s.aztecTime = 1_300n
		const post = ports.post
		ports.post = async () => {
			throw new Error("proof failed")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		ports.post = post
		const matched = s.l1.number
		// Ethereum moves on inside the floor: the matched removal goes out at its own block, once it reads again.
		advance(root(set3), set3)
		ports.aspRootAt = async (e) => (e.number === matched ? root(revoked) : s.chainRoot)
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 2n, poolRoot: root(revoked), l1Block: matched } })
	})

	it("with a cadence, reads the lists of a send that landed before falling back past a deferred attempt", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			listCadenceSec: 900n,
			aspFloorMs: 300_000,
			now: () => Number(s.aztecTime) * 1000,
		})
		expect((await bot.tick()).post).toBe(true)
		// A removal goes out and its wait times out before it lands.
		const landed = [1n, 5n].map(aspLeaf)
		advance(root(landed), landed)
		s.aztecTime = 1_300n
		const post = ports.post
		let sent: PostArgs | undefined
		ports.post = async (a, onSent) => {
			onSent()
			sent = a
			throw new Error("post_root: timed out")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		ports.post = post
		// Over the record still current, set2 only adds, so it waits at the block it matched.
		advance(root(set2), set2)
		s.aztecTime = 1_600n
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		const matched = s.l1.number
		// The removal lands, and Ethereum moves on inside the floor: against the landed lists, set2 drops label 5.
		const first = sent as PostArgs
		s.record = recordAfter(s.record, first)
		advance(root(set3), set3)
		ports.aspRootAt = async (e) => (e.number === matched ? root(set2) : s.chainRoot)
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 3n, poolRoot: root(set2), l1Block: matched } })
	})

	it("with a cadence, reads removals over an older record brought back by a rewind only once it holds that record's lists", async () => {
		for (const relearn of [false, true]) {
			const { s, ports, advance } = chain()
			const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
			expect((await bot.tick()).post).toBe(true)
			const first = s.record
			advance(root(set2), set2)
			s.aztecTime = 1_600n
			expect((await bot.tick()).post).toBe(true)
			// A rewind brings back the first record, whose lists the bot last posted before set2.
			s.record = first
			if (relearn) {
				advance(root(set1), set1)
				expect((await bot.tick()).post).toBe(false)
			}
			const revoked = [1n].map(aspLeaf)
			advance(root(revoked), revoked)
			// Known limit: over lists it does not know, the removal keeps the cadence's rules.
			expect((await bot.tick()).post, relearn ? "known" : "unknown").toBe(relearn)
		}
	})

	it("with a cadence, posts a held change at the block it matched when an attempt finds no match, once that block reads again", async () => {
		const set4 = [1n, 2n, 3n, 4n, 5n].map(aspLeaf)
		// Reads of the matched block that fail: none, one (a dropped request), or every one (a reorged block).
		for (const failing of [0, 1, Number.POSITIVE_INFINITY]) {
			const { s, ports, advance } = chain()
			const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
			expect((await bot.tick()).post).toBe(true)
			advance(root(set2), set2)
			expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
			const matched = s.l1.number
			// Ethereum moves on to set3 while the API already serves set4: no set matches the selected block.
			advance(root(set3), set4)
			let failed = 0
			// A failed read throws synchronously, as an adapter can before it returns a promise.
			ports.aspRootAt = (e) => {
				if (e.number !== matched) return Promise.resolve(s.chainRoot)
				if (failed++ < failing) throw new Error("block not canonical")
				return Promise.resolve(root(set2))
			}
			s.aztecTime = 1_600n
			for (let i = 0; i < Math.min(failing, 2); i++)
				expect(await bot.tick()).toEqual({ post: false, reason: "matched_block_unconfirmed" })
			if (failing === Number.POSITIVE_INFINITY) {
				expect(s.record.sequence).toBe(1n)
				continue
			}
			expect((await bot.tick()).post).toBe(true)
			expect(s.record).toMatchObject({ sequence: 2n, poolRoot: root(set2), l1Block: matched })
		}
	})

	it("with a cadence, waits for a deferred attempt whatever the root's age, then posts the held set when the floor ends", async () => {
		const set4 = [1n, 2n, 3n, 4n, 5n].map(aspLeaf)
		const { s, ports, advance } = chain()
		s.l1 = { ...s.l1, timestamp: 600n }
		const bot = new Poster(ports, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			listCadenceSec: 900n,
			aspFloorMs: 300_000,
			now: () => Number(s.aztecTime) * 1000,
		})
		expect((await bot.tick()).post).toBe(true)
		advance(root(set2), set2)
		s.aztecTime = 1_300n
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		const matched = s.l1.number
		advance(root(set3), set4)
		ports.aspRootAt = async (e) => (e.number === matched ? root(set2) : s.chainRoot)
		// Inside the floor, a newer set may yet match and batch with the held one.
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_deferred" })
		s.aztecTime = 1_700n
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		// Deferred again, past the cadence: no age releases the wait, so it lasts at most one floor.
		s.aztecTime = 1_950n
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_deferred" })
		s.aztecTime = 2_000n
		expect((await bot.tick()).post).toBe(true)
		expect(s.record).toMatchObject({ sequence: 2n, poolRoot: root(set2), l1Block: matched })
	})

	it("starts the cadence from a change post whose send failed but which landed", async () => {
		const { s, ports, advance } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		advance(root(set2), set2)
		s.aztecTime = 1_600n
		const post = ports.post
		ports.post = async (a, sent) => {
			await post(a, sent)
			throw new Error("inclusion block unreadable")
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		ports.post = post
		expect(s.record.poolRoot).toBe(root(set2))
		advance(root(set3), set3)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
	})

	it("credits a landed post by its sequence and roots, across a failed retry, and never one another process made", async () => {
		const set4 = [1n, 2n, 3n, 4n, 5n].map(aspLeaf)
		for (const landedBy of ["us", "another"] as const) {
			const { s, ports, advance } = chain()
			const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
			expect((await bot.tick()).post).toBe(true)
			advance(root(set2), set2)
			s.aztecTime = 1_600n
			// Two sends that throw without landing yet: set2's, then a retry carrying set3.
			const post = ports.post
			const sent: PostArgs[] = []
			ports.post = async (a) => {
				sent.push(a)
				throw new Error("send timed out")
			}
			expect(await bot.tick()).toEqual({ post: false, reason: "error" })
			advance(root(set3), set3)
			expect(await bot.tick()).toEqual({ post: false, reason: "error" })
			ports.post = post
			// The first send lands at sequence 2, or another process lands the same roots at sequence 3.
			const first = sent[0] as PostArgs
			const sequence = landedBy === "us" ? first.sequence : first.sequence + 1n
			s.record = { ...recordAfter(s.record, first), sequence }
			advance(root(set4), set4)
			expect((await bot.tick()).post).toBe(landedBy === "another")
		}
	})

	it("posts at once after set_poster clears the record, even during a hold", async () => {
		const { s, ports, advance, reset } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		reset()
		expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: 3n, poolRoot: root(set2) } })
		expect(s.record.sequence).toBe(3n)
	})

	it("keeps the birth root while the birth leaves stay, and builds it again when they change", async () => {
		const { s, ports, advance } = chain()
		let births = [aspLeaf(7n)]
		const bot = poster({ ...ports, birthLeaves: async () => ({ leaves: [...births], counts: NO_BIRTHS }) })
		expect((await bot.tick()).post).toBe(true)
		const first = s.record.birthRoot
		advance(root(set2), set2)
		expect((await bot.tick()).post).toBe(true)
		expect(s.record.birthRoot).toBe(first)
		births = [aspLeaf(8n), aspLeaf(7n)]
		advance(root(set3), set3)
		expect((await bot.tick()).post).toBe(true)
		expect(s.record.birthRoot).toBe(root([aspLeaf(7n), aspLeaf(8n)].sort((a, b) => (a < b ? -1 : 1))))
	})

	it("after a restart, holds the chain's record when its roots and lengths are the lists it builds", async () => {
		const ours = chain()
		ours.s.record = {
			sequence: 1n,
			poolRoot: root(set1),
			birthRoot: root([]),
			l1Block: 10n,
			rootTime: 900n,
			root: combineRoots(root(set1), root([])),
			priorRoot: 0n,
			poolSize: 2n,
			birthSize: 0n,
		}
		const kept = new SnapshotBook()
		await poster(ours.ports, kept).tick()
		expect(kept.has(1n)).toBe(true)
	})

	it("serves the body of a send that timed out and landed after a re-post at its sequence with other lists", async () => {
		const { s, ports, advance } = chain()
		const book = new SnapshotBook()
		let late: PostArgs | undefined
		const p: Ports = {
			...ports,
			post: async (a, sent) => {
				if (a.sequence === 2n && !late) {
					// Sent, but its wait timed out; it lands later.
					sent()
					late = a
					throw new Error("post_root: timed out")
				}
				if (late && s.record.sequence < late.sequence) {
					// The re-post reaches the node, then the late send lands first, so the re-post reverts.
					sent()
					s.record = recordAfter(s.record, late)
					throw new Error("post_root: reverted")
				}
				return ports.post(a, sent)
			},
		}
		const bot = new Poster(p, book, { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		// Past the cadence, so set2 posts at once.
		s.aztecTime = 1_570n
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		advance(root(set3), set3)
		// The re-post at 2 carries set3, and loses to set2's send.
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		expect(s.record).toMatchObject({ sequence: 2n, poolRoot: root(set2) })
		expect(respond("GET", "/v1/snapshots/2", book).status).toBe(404)
		// set3 waits for the cadence, so the record that landed is the one to serve.
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		expect(["latest", "2"].map((n) => respond("GET", `/v1/snapshots/${n}`, book).status)).toEqual([200, 200])
		expect(parseAspSnapshot(JSON.parse(book.body("latest")!)).poolLeaves).toEqual(set2)
	})
})

describe("a tick's own time", () => {
	/** A poster on a fake clock, in ms, that logs every line with its fields. */
	function timed(opts: { tickWarnSec?: number; pendingStallTicks?: number } = {}) {
		const c = chain()
		const clock = { ms: 0 }
		const lines: Record<string, unknown>[] = []
		c.ports.log = (event, f) => lines.push({ event, ...f })
		const book = new SnapshotBook()
		const bot = new Poster(c.ports, book, { self: SELF, inclusionMarginSec: 144n, now: () => clock.ms, ...opts })
		return { ...c, clock, lines, book, bot }
	}
	const counts = (c: Partial<typeof NO_BIRTHS>) => ({ ...NO_BIRTHS, births: 3, fresh: 1, ...c })

	it("puts the tick's duration on every line it writes, and the birth counts once the births are scanned", async () => {
		const t = timed()
		t.ports.birthLeaves = async () => {
			t.clock.ms += 2_500
			return { leaves: [], counts: counts({}) }
		}
		await t.bot.tick()
		expect(t.lines.find((l) => l.event === "posted")).toMatchObject({ tickMs: 2_500, births: 3, fresh: 1, pending: 0, rescan: "none" })
		t.s.poster = 0xdeadn
		await t.bot.tick()
		const halt = t.lines.find((l) => l.event === "not_poster")
		expect(halt).toMatchObject({ tickMs: 0 })
		expect(halt).not.toHaveProperty("births")
		t.ports.poster = async () => {
			throw new Error("node down")
		}
		await t.bot.tick()
		expect(t.lines.find((l) => l.event === "tick_failed")).toMatchObject({ tickMs: 0, error: "client Error" })
	})

	it("writes one tick_slow line for a tick that decides past the setting, an early halt or a failed tick included, but not for the wait for inclusion", async () => {
		const t = timed({ tickWarnSec: 60 })
		const post = t.ports.post
		t.ports.post = async (a, sent) => {
			t.clock.ms += 600_000
			return post(a, sent)
		}
		await t.bot.tick()
		expect(t.lines.filter((l) => l.event === "tick_slow")).toEqual([])
		t.ports.selectL1 = async () => {
			t.clock.ms += 61_000
			return null
		}
		await t.bot.tick()
		t.ports.selectL1 = async () => {
			t.clock.ms += 61_000
			throw new Error("anvil down")
		}
		await t.bot.tick()
		expect(t.lines.filter((l) => l.event === "tick_slow").map((l) => [l.decisionMs, l.limitSec])).toEqual([
			[61_000, 60],
			[61_000, 60],
		])
	})

	it("halts while a birth is pending, warns once when the pending count stops falling and once while some stay unresolved", async () => {
		const t = timed({ pendingStallTicks: 3 })
		const seen = [5, 5, 5, 5, 4, 4, 4, 4, 0].map((pending) => ({ pending, unresolved: 1 }))
		t.ports.birthLeaves = async () => {
			const c = seen.shift() ?? { pending: 0, unresolved: 0 }
			if (c.pending > 0) return { leaves: null, counts: counts(c), error: new Error("node: 429") }
			return { leaves: [], counts: counts(c) }
		}
		for (let i = 0; i < 8; i++) expect(await t.bot.tick()).toEqual({ post: false, reason: "births_pending" })
		expect(t.lines.filter((l) => l.event === "births_pending").every((l) => l.error === "client Error")).toBe(true)
		expect((await t.bot.tick()).post).toBe(true)
		const warnings = t.lines.filter((l) => l.event === "births_stalled" || l.event === "births_unresolved")
		expect(warnings.map((l) => [l.event, l.pending, l.lowest])).toEqual([
			["births_unresolved", 5, undefined],
			["births_stalled", 5, 5],
			["births_stalled", 4, 4],
		])
	})

	it("skips a post that the time spent building its body makes too late, changing nothing, and keeps a body held earlier", async () => {
		const t = timed()
		/** Serializing takes `slow` ms: the body rebuilds both trees. */
		let slow = 0
		const prepare = t.book.prepare.bind(t.book)
		t.book.prepare = (snapshot) => {
			t.clock.ms += slow
			return prepare(snapshot)
		}
		// A first send times out after its body was held under sequence 1.
		const post = t.ports.post
		t.ports.post = async (_, sent) => {
			sent()
			throw new Error("timeout")
		}
		expect(await t.bot.tick()).toEqual({ post: false, reason: "error" })
		const held = t.book.body(1n)
		expect(held).toBeDefined()
		// 244 s of lag at the read: 1557 s more lands the post past 1800 s.
		t.ports.post = post
		slow = 1_557_000
		t.s.chainRoot = root(set2)
		t.s.aspLeaves = set2
		expect(await t.bot.tick(true)).toEqual({ post: false, reason: "lag" })
		expect(t.book.body(1n)).toBe(held)
		expect(t.s.record.sequence).toBe(0n)
		expect(t.lines.find((l) => l.event === "lag")).toMatchObject({ atSend: true, sequence: 0n })
		slow = 0
		expect(await t.bot.tick()).toMatchObject({ post: true, args: { sequence: 1n, poolRoot: root(set2) } })
		expect(parseAspSnapshot(JSON.parse(t.book.body(1n) as string)).poolLeaves).toEqual(set2)
	})
})

describe("Ethereum answers checked against the API and the record", () => {
	/** A bot on a 300 s floor whose clock is Aztec's, and a matched tick 300 s on, asked to post unchanged lists. */
	function floored(p: Ports, s: ReturnType<typeof chain>["s"]) {
		const bot = new Poster(p, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			aspFloorMs: 300_000,
			now: () => Number(s.aztecTime) * 1000,
		})
		const matchedTick = async () => {
			s.aztecTime += 300n
			s.l1 = { number: s.l1.number + 25n, hash: `0x${(s.l1.number + 25n).toString(16)}`, timestamp: s.aztecTime - 100n }
			expect((await bot.tick(true)).post).toBe(true)
		}
		return { bot, matchedTick }
	}

	it("lends nothing from a matched tick's ask that failed: a change in its floor waits", async () => {
		const { s, ports, advance } = chain()
		let down = false
		const aspRoot = async () => {
			if (down) throw new Error("timed out")
			return ports.aspRoot()
		}
		const { bot, matchedTick } = floored({ ...ports, aspRoot }, s)
		expect((await bot.tick()).post).toBe(true)
		await matchedTick()
		down = true
		await matchedTick()
		down = false
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_deferred" })
		expect(s.fetches).toBe(1)
	})

	it("downloads an unchanged list once when Ethereum's root leads the API's in a matched tick's floor, again only after a failed download", async () => {
		for (const fails of [false, true]) {
			const { s, ports } = chain()
			const aspLeaves = async () => {
				if (fails && s.fetches === 1) {
					s.fetches++
					throw new Error("connection reset")
				}
				return ports.aspLeaves()
			}
			const { bot, matchedTick } = floored({ ...ports, aspLeaves }, s)
			expect((await bot.tick()).post).toBe(true)
			await matchedTick()
			// Ethereum's root moves to set2's while the API still serves set1.
			s.chainRoot = root(set2)
			s.aztecTime += 30n
			const reason = fails ? "error" : "asp_root_mismatch"
			expect(await bot.tick(), `fails ${fails}`).toEqual({ post: false, reason })
			expect([s.roots, s.fetches]).toEqual([2, 2])
			s.aztecTime += 30n
			expect(await bot.tick()).toEqual({ post: false, reason: "asp_deferred" })
			// No matched tick asks while Ethereum's root is unmatched, so nothing is lent again; after a failed
			// download the held set is gone, and the next attempt downloads the unchanged list once more.
			for (const roots of [3, 4]) {
				s.aztecTime += 300n
				expect(await bot.tick()).toEqual({ post: false, reason: "asp_root_mismatch" })
				expect([s.roots, s.fetches], `fails ${fails}`).toEqual([roots, fails ? 3 : 2])
			}
		}
	})

	it("posts a root change, and a recovery after a reset, on the first tick in the floor of a matched tick's ask, asking nothing more", async () => {
		for (const apiAhead of [false, true]) {
			const { s, ports, advance, reset } = chain()
			const { bot, matchedTick } = floored(ports, s)
			expect((await bot.tick()).post).toBe(true)
			// The API serves set2 before the selected block holds it, either before this ask or only after it.
			if (apiAhead) s.aspLeaves = set2
			await matchedTick()
			expect([s.roots, s.fetches], `ahead ${apiAhead}`).toEqual([2, 1])
			advance(root(set2), set2)
			expect(await bot.tick(), `ahead ${apiAhead}`).toMatchObject({ post: true, args: { poolRoot: root(set2) } })
			expect([s.roots, s.fetches]).toEqual([2, 2])
			// A reset drops the matched set; the next tick in that ask's floor downloads it again and posts.
			await matchedTick()
			reset()
			s.aztecTime += 30n
			expect(await bot.tick()).toMatchObject({ post: true, args: { sequence: s.record.sequence, poolRoot: root(set2) } })
			expect([s.roots, s.fetches]).toEqual([3, 3])
		}
	})

	it("asks the API's root once per floor while Ethereum's matches, never its leaves, and logs a different root or none with its age", async () => {
		const { s, ports } = chain()
		const lines: [string, Record<string, unknown> | undefined][] = []
		const p: Ports = { ...ports, log: (event, fields) => lines.push([event, fields]) }
		const bot = new Poster(p, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			aspFloorMs: 300_000,
			now: () => Number(s.aztecTime) * 1000,
		})
		// A tick at a new head whose root is the matched set's: unchanged lists, so it posts nothing, and asks after deciding.
		const matched = async () => {
			s.aztecTime += 300n
			s.l1 = { number: s.l1.number + 25n, hash: `0x${(s.l1.number + 25n).toString(16)}`, timestamp: s.aztecTime - 100n }
			return await bot.tick()
		}
		const unchanged = { post: false, reason: "unchanged" }
		expect((await bot.tick()).post).toBe(true)
		expect(await matched()).toEqual(unchanged)
		// The API drops label 2; every new head still answers the root of the set that held it.
		s.aspLeaves = [1n].map(aspLeaf)
		expect([await matched(), await matched()]).toEqual([unchanged, unchanged])
		p.aspRoot = async () => {
			s.roots++
			throw new Error("asp down")
		}
		expect(await matched()).toEqual(unchanged)
		const asks = lines.filter(([e]) => e === "asp_root_differs" || e === "asp_root_unconfirmed")
		expect(asks.map(([e, f]) => [e, f?.sinceSec])).toEqual([
			["asp_root_differs", 300n],
			["asp_root_differs", 600n],
			["asp_root_unconfirmed", 900n],
		])
		expect(asks[0]?.[1]).toMatchObject({ chainRoot: root(set1), apiRoot: root([1n].map(aspLeaf)) })
		// One root request per floor, the download only at the first match.
		expect([s.roots, s.fetches]).toEqual([5, 1])
	})

	it("asks after the tick decides, only logs an ask that fails or throws, and lets that ask use the floor", async () => {
		const { s, ports, advance } = chain()
		const order: string[] = []
		const lines: Record<string, unknown>[] = []
		const p: Ports = {
			...ports,
			post: async (a, sent) => {
				order.push("post")
				return ports.post(a, sent)
			},
			log: (event, f) => lines.push({ event, ...f }),
		}
		const bot = new Poster(p, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			aspFloorMs: 300_000,
			now: () => Number(s.aztecTime) * 1000,
		})
		expect((await bot.tick()).post).toBe(true)
		// A post asked for at a newer block; the ask throws before returning a promise.
		s.aztecTime += 300n
		s.l1 = { number: 11n, hash: "0x0b", timestamp: s.aztecTime - 100n }
		p.aspRoot = () => {
			order.push("ask")
			throw new Error("asp down")
		}
		expect((await bot.tick(true)).post).toBe(true)
		expect(order).toEqual(["post", "post", "ask"])
		expect(lines.find((l) => l.event === "asp_root_unconfirmed")).toMatchObject({
			chainRoot: root(set1),
			l1Block: 11n,
			sinceSec: 300n,
			error: "client Error",
		})
		// Ethereum's root moves inside the floor that failed ask started: no request until it ends.
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "asp_deferred" })
		expect(order).toEqual(["post", "post", "ask"])
	})

	it("asks after a send that fails too, and logs an ask's rejection that is not an Error", async () => {
		const { s, ports } = chain()
		const lines: Record<string, unknown>[] = []
		const p: Ports = { ...ports, log: (event, f) => lines.push({ event, ...f }) }
		const bot = new Poster(p, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n })
		expect((await bot.tick()).post).toBe(true)
		s.aztecTime += 300n
		s.l1 = { number: 11n, hash: "0x0b", timestamp: s.aztecTime - 100n }
		p.post = async () => {
			throw new Error("timed out")
		}
		p.aspRoot = async () => {
			throw Object.create(null)
		}
		expect(await bot.tick(true)).toEqual({ post: false, reason: "error" })
		expect(lines.find((l) => l.event === "asp_root_unconfirmed")).toMatchObject({
			l1Block: 11n,
			l1Hash: "0x0b",
			error: "a rejection that is not an Error",
		})
		expect(lines.find((l) => l.event === "tick_failed")).toMatchObject({ error: "client Error" })
	})

	it("counts sinceSec from the API's last answer naming the matched root, from a match after a reset, and never below 0", async () => {
		const { s, ports, reset } = chain()
		const lines: Record<string, unknown>[] = []
		const bot = new Poster({ ...ports, log: (event, f) => lines.push({ event, ...f }) }, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
		})
		const at = async (time: bigint, chainRoot: bigint, served: bigint[]) => {
			s.aztecTime = time
			s.chainRoot = chainRoot
			s.aspLeaves = served
			await bot.tick()
		}
		await at(1_000n, root(set1), set1)
		await at(1_100n, root(set1), set2)
		// Ethereum's root moves on while the API names the matched one again: that answer counts.
		await at(1_200n, root(set3), set1)
		await at(1_300n, root(set1), set2)
		reset()
		await at(1_400n, root(set1), set1)
		await at(1_450n, root(set1), set2)
		// The pinned block's time went back.
		await at(1_390n, root(set1), set2)
		const differs = lines.filter((l) => l.event === "asp_root_differs").map((l) => l.sinceSec)
		expect(differs).toEqual([100n, 100n, 50n, 0n])
	})

	it("refuses a far block before it can replace the block a held change matched at", async () => {
		const set4 = [1n, 2n, 3n, 4n, 5n].map(aspLeaf)
		const { s, ports, advance } = chain()
		const lines: Record<string, unknown>[] = []
		const ceilings: bigint[] = []
		const p: Ports = {
			...ports,
			selectL1: async (_t, max) => {
				ceilings.push(max)
				return s.l1
			},
			log: (event, f) => lines.push({ event, ...f }),
		}
		const bot = new Poster(p, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		expect((await bot.tick()).post).toBe(true)
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		const matched = s.l1
		s.ceiling = matched.number
		s.l1 = { number: 2n ** 64n - 1n, hash: "0xff", timestamp: s.aztecTime - 100n }
		const read: bigint[] = []
		p.aspRootAt = async (e) => {
			read.push(e.number)
			return s.chainRoot
		}
		expect(await bot.tick()).toEqual({ post: false, reason: "l1_block_ahead" })
		expect(lines.find((l) => l.event === "l1_block_ahead")).toMatchObject({
			sequence: 1n,
			l1Block: 2n ** 64n - 1n,
			l1Hash: "0xff",
			l1Ceiling: 11n,
		})
		expect(ceilings.at(-1)).toBe(11n)
		// Refused before the registry is read at it.
		expect(read).toEqual([])
		// Ethereum moves on to set3 while the API already serves set4: the held set2 posts where it matched.
		s.ceiling = undefined
		s.l1 = matched
		advance(root(set3), set4)
		p.aspRootAt = async (e) => (e.number === matched.number ? root(set2) : s.chainRoot)
		s.aztecTime = 1_600n
		expect(await bot.tick()).toMatchObject({ post: true, args: { poolRoot: root(set2), l1Block: matched.number } })
	})

	it("refuses a held change's block once the node's Ethereum block moves back more than 32 below it", async () => {
		const { s, ports, advance } = chain()
		const lines: Record<string, unknown>[] = []
		const bot = new Poster({ ...ports, log: (event, f) => lines.push({ event, ...f }) }, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			listCadenceSec: 600n,
		})
		expect((await bot.tick()).post).toBe(true)
		s.l1 = { number: 100n, hash: "0x64", timestamp: s.aztecTime - 100n }
		advance(root(set2), set2)
		expect(await bot.tick()).toEqual({ post: false, reason: "list_held" })
		// An Aztec rewind, or a node behind the last one: the ceiling and an honest selection fall to block 60,
		// where Ethereum's root is set1 again, so the held set2 at block 101 is the one the tick would post.
		s.ceiling = 60n
		s.l1 = { number: 60n, hash: "0x3c", timestamp: s.aztecTime - 100n }
		s.chainRoot = root(set1)
		expect(await bot.tick()).toEqual({ post: false, reason: "l1_block_ahead" })
		expect(lines.filter((l) => l.event === "l1_block_ahead")).toMatchObject([
			{ sequence: 1n, l1Block: 101n, l1Hash: "0x65", l1Ceiling: 60n },
		])
	})

	it("posts nothing for a head past the node's own Ethereum block, before and after a reset, then posts honest heads", async () => {
		const { s, ports, reset } = chain()
		const bot = new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n })
		expect((await bot.tick()).post).toBe(true)
		// The node saw the tip's checkpoint land in block 35; the Ethereum endpoint answers a head far past it.
		const farHead = () => {
			s.aztecTime += 300n
			s.ceiling = 35n
			s.l1 = { number: 2n ** 64n - 1n, hash: "0xff", timestamp: s.aztecTime - 100n }
		}
		farHead()
		expect(await bot.tick()).toEqual({ post: false, reason: "l1_block_ahead" })
		expect(s.record.l1Block).toBe(10n)
		reset()
		farHead()
		expect(await bot.tick()).toEqual({ post: false, reason: "l1_block_ahead" })
		expect(s.record.l1Block).toBe(0n)
		s.l1 = { number: 35n, hash: "0x23", timestamp: s.aztecTime - 100n }
		expect((await bot.tick()).post).toBe(true)
		expect(s.logs.filter((l) => l === "l1_block_ahead")).toHaveLength(2)
	})

	it("fails the tick, posting nothing, when the node names no Ethereum block for the tip's checkpoint", async () => {
		const { s, ports } = chain()
		const failing = async (): Promise<bigint> => {
			throw new Error("node: no Ethereum block")
		}
		const bot = new Poster({ ...ports, l1PublishBlock: failing }, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n })
		expect(await bot.tick()).toEqual({ post: false, reason: "error" })
		expect(s.record.sequence).toBe(0n)
	})
})

describe("outstanding sends at one sequence", () => {
	const setOf = (n: number) => Array.from({ length: n }, (_, i) => aspLeaf(BigInt(i + 1)))
	/**
	 * Sends that reach the node and time out, fail before they have a hash, land, or land with the node's
	 * acknowledgement lost: the test says which. A logger that cannot write `unwritable` throws on it.
	 */
	function outstanding(unwritable?: string, listCadenceSec?: bigint) {
		const c = chain()
		const book = new SnapshotBook()
		const lines: Record<string, unknown>[] = []
		const timedOut: PostArgs[] = []
		const mode = { now: "land" as "land" | "timeout" | "unsent" | "lost" }
		const ports: Ports = {
			...c.ports,
			post: async (a, sent) => {
				if (mode.now === "unsent") throw new Error("proof failed")
				if (mode.now === "land") return c.ports.post(a, sent)
				if (mode.now === "lost") {
					await c.ports.post(a, () => {})
					throw new Error("socket hang up")
				}
				sent()
				timedOut.push(a)
				throw new Error("post_root: timed out")
			},
			log: (event, f) => {
				if (event === unwritable) throw new Error("ENOSPC")
				lines.push({ event, ...f })
			},
		}
		const bot = new Poster(ports, book, { self: SELF, inclusionMarginSec: 144n, ...(listCadenceSec ? { listCadenceSec } : {}) })
		const land = (a: PostArgs) => {
			c.s.record = recordAfter(c.s.record, a)
		}
		const status = (n: string) => respond("GET", `/v1/snapshots/${n}`, book).status
		const leavesAt = (n: bigint) => parseAspSnapshot(JSON.parse(book.body(n) as string)).poolLeaves
		return { ...c, book, lines, timedOut, mode, bot, land, status, leavesAt }
	}

	it("serves whichever of two sends at one sequence lands, and neither while both are outstanding", async () => {
		for (const winner of [0, 1]) {
			const t = outstanding()
			expect((await t.bot.tick()).post).toBe(true)
			t.mode.now = "timeout"
			t.advance(root(set2), set2)
			await t.bot.tick()
			// One send outstanding at 2: its body is served, as the record may name it any moment.
			expect(t.status("2")).toBe(200)
			t.advance(root(set3), set3)
			await t.bot.tick()
			expect(t.status("2")).toBe(404)
			t.land(t.timedOut[winner] as PostArgs)
			t.mode.now = "land"
			// Other lists, so the winner's body can come only from the sends held at 2.
			t.advance(root(setOf(5)), setOf(5))
			await t.bot.tick()
			expect(t.leavesAt(2n), `winner ${winner}`).toEqual([set2, set3][winner])
		}
	})

	it("drops sends never resolved at a sequence the record moved past, and serves none of them", async () => {
		const t = outstanding()
		expect((await t.bot.tick()).post).toBe(true)
		t.mode.now = "timeout"
		t.advance(root(set2), set2)
		await t.bot.tick()
		t.advance(root(set3), set3)
		await t.bot.tick()
		// set2 lands at 2 and `set_poster` clears the record at 3, both before the bot reads again.
		t.land(t.timedOut[0] as PostArgs)
		t.reset()
		t.mode.now = "land"
		// Both go at once.
		t.s.aztecTime += 30n
		await t.bot.tick()
		expect([t.book.has(2n), t.status("2")]).toEqual([false, 404])
	})

	it("waits for a send whose dropped body the logger cannot report", async () => {
		const t = outstanding("body_dropped")
		expect((await t.bot.tick()).post).toBe(true)
		t.mode.now = "timeout"
		for (const n of [3, 4, 5, 6]) {
			t.advance(root(setOf(n)), setOf(n))
			await t.bot.tick()
		}
		t.mode.now = "land"
		t.advance(root(setOf(7)), setOf(7))
		expect(await t.bot.tick()).toMatchObject({ post: true, args: { sequence: 2n, poolRoot: root(setOf(7)) } })
		expect(t.leavesAt(2n)).toEqual(setOf(7))
	})

	it("logs a record it holds no body for, as after a send whose acknowledgement was lost", async () => {
		const t = outstanding()
		expect((await t.bot.tick()).post).toBe(true)
		t.mode.now = "lost"
		t.advance(root(set2), set2)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "error" })
		expect(t.lines.filter((l) => l.event === "record_unheld")).toEqual([])
		// It landed; the lists move before the next tick, so this tick cannot hold its body again.
		t.mode.now = "timeout"
		t.advance(root(set3), set3)
		await t.bot.tick()
		expect(t.lines.filter((l) => l.event === "record_unheld")).toMatchObject([
			{ sequence: 2n, poolRoot: root(set2), birthRoot: root([]) },
		])
		expect([t.status("2"), t.status("latest")]).toEqual([404, 404])
	})

	it("holds no body for a send that fails before it has a hash", async () => {
		const t = outstanding()
		expect((await t.bot.tick()).post).toBe(true)
		t.mode.now = "unsent"
		t.advance(root(set2), set2)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "error" })
		expect([t.book.has(2n), t.status("2"), t.status("latest")]).toEqual([false, 404, 200])
	})

	it(`keeps one pending send per pair of lists at a sequence with its latest read, at most ${MAX_HELD_PER_SEQUENCE}, and leaves the cadence alone when one is dropped`, async () => {
		const t = outstanding()
		type State = { pending: { poolRoot: bigint; readTime: bigint }[]; evicted: Map<bigint, bigint>; lastChangeReadTime: bigint | null }
		const state = t.bot as unknown as State
		expect((await t.bot.tick()).post).toBe(true)
		const posted = state.lastChangeReadTime
		// The same lists fail before they have a hash on every tick: one entry, at the latest read, not one per tick.
		t.mode.now = "unsent"
		t.advance(root(setOf(3)), setOf(3))
		for (let i = 0; i < 6; i++) {
			t.s.aztecTime += 10n
			await t.bot.tick()
		}
		expect(state.pending.map((p) => [p.poolRoot, p.readTime])).toEqual([[root(setOf(3)), t.s.aztecTime]])
		t.mode.now = "timeout"
		for (const n of [4, 5, 6, 7]) {
			t.advance(root(setOf(n)), setOf(n))
			await t.bot.tick()
		}
		// A fifth pair drops the oldest into `evicted`; the cadence's start stays the last landed change's.
		expect(state.pending.map((p) => p.poolRoot)).toEqual([4, 5, 6, 7].map((n) => root(setOf(n))))
		expect([...state.evicted.keys()]).toEqual([2n])
		expect(state.lastChangeReadTime).toBe(posted)
		// Neither grows past its bound however many lists fail, and a reset forgets both.
		for (let n = 8; n < 40; n++) {
			t.advance(root(setOf(n)), setOf(n))
			await t.bot.tick()
		}
		expect([state.pending.length, state.evicted.size]).toEqual([MAX_HELD_PER_SEQUENCE, 1])
		// A prune can move the record back, leaving sends held at higher sequences: the bounds in all still hold.
		for (let back = 60n; back > 0n; back -= 5n) {
			t.s.record = { ...t.s.record, sequence: back }
			for (let n = 3; n <= 3 + MAX_HELD_PER_SEQUENCE; n++) {
				t.advance(root(setOf(n)), setOf(n))
				await t.bot.tick()
			}
		}
		expect([state.pending.length, state.evicted.size]).toEqual([2 * MAX_HELD_PER_SEQUENCE, 2 * MAX_HELD_PER_SEQUENCE])
		t.reset()
		t.mode.now = "land"
		await t.bot.tick()
		expect([state.pending.length, state.evicted.size]).toEqual([0, 0])
	})

	describe("with a cadence", () => {
		/** A landed change at 1,000, the cadence passed, then five failed sends of new lists at sequence 2: the first is dropped. */
		const afterOutage = async () => {
			const t = outstanding(undefined, 600n)
			expect((await t.bot.tick()).post).toBe(true)
			t.s.aztecTime = 1_600n
			t.mode.now = "timeout"
			for (const n of [3, 4, 5, 6, 7]) {
				t.advance(root(setOf(n)), setOf(n))
				expect(await t.bot.tick()).toEqual({ post: false, reason: "error" })
			}
			t.mode.now = "land"
			return t
		}

		it("posts a change at once when the outage ends, as no dropped send landed", async () => {
			const t = await afterOutage()
			t.advance(root(setOf(8)), setOf(8))
			expect(await t.bot.tick()).toMatchObject({ post: true, args: { sequence: 2n, poolRoot: root(setOf(8)) } })
		})

		it("holds the next change for the cadence from the latest dropped read when a record at its sequence may be a dropped send", async () => {
			const t = await afterOutage()
			const dropped = t.timedOut[0] as PostArgs
			t.land(dropped)
			// The dropped send for set3 was read at 1,630, after the cadence's last start at 1,000.
			t.advance(root(setOf(8)), setOf(8))
			expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
			expect(t.lines.find((l) => l.event === "list_held")).toMatchObject({ sequence: 2n, dueAt: 1_630n + 600n })
			t.s.aztecTime = 1_630n + 600n
			expect(await t.bot.tick()).toMatchObject({ post: true, args: { sequence: 3n, poolRoot: root(setOf(8)) } })
		})

		it("keeps the outstanding sends across a feed size mismatch, so a dropped one that lands still holds the cadence", async () => {
			const t = await afterOutage()
			// The feed serves the record's own root with another length: the feed's sets are dropped, not the sends.
			t.s.record = { ...t.s.record, poolSize: 99n }
			t.advance(root(set1), set1)
			expect(await t.bot.tick()).toEqual({ post: false, reason: "size_mismatch" })
			t.land(t.timedOut[0] as PostArgs)
			t.advance(root(setOf(8)), setOf(8))
			expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
			expect(t.lines.find((l) => l.event === "list_held")).toMatchObject({ sequence: 2n, dueAt: 1_630n + 600n })
		})

		it("starts the cadence from a retried send's latest read when one of its sends lands", async () => {
			const t = outstanding(undefined, 600n)
			expect((await t.bot.tick()).post).toBe(true)
			t.s.aztecTime = 1_600n
			t.mode.now = "timeout"
			t.advance(root(setOf(3)), setOf(3))
			await t.bot.tick()
			t.s.aztecTime += 200n
			await t.bot.tick()
			// The first send lands; the second, read 200 s later, might have instead.
			t.land(t.timedOut[0] as PostArgs)
			t.mode.now = "land"
			t.advance(root(setOf(4)), setOf(4))
			t.s.aztecTime = 1_630n + 600n
			expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
			t.s.aztecTime = 1_830n + 600n
			expect((await t.bot.tick()).post).toBe(true)
		})
	})

	it("holds at most four sends at one sequence: a fifth drops the oldest, whose record then has no body here", async () => {
		expect(MAX_HELD_PER_SEQUENCE).toBe(4)
		const t = outstanding()
		expect((await t.bot.tick()).post).toBe(true)
		t.mode.now = "timeout"
		for (const n of [3, 4, 5, 6, 7]) {
			t.advance(root(setOf(n)), setOf(n))
			await t.bot.tick()
		}
		expect(t.timedOut.map((a) => a.sequence)).toEqual([2n, 2n, 2n, 2n, 2n])
		expect(t.lines.filter((l) => l.event === "body_dropped")).toMatchObject([{ sequence: 2n, poolRoot: root(setOf(3)) }])
		// The oldest lands after all: its record serves nothing here until the next post.
		t.land(t.timedOut[0] as PostArgs)
		t.mode.now = "land"
		expect((await t.bot.tick()).post).toBe(true)
		expect([t.status("2"), t.status("latest"), t.s.record.sequence]).toEqual([404, 200, 3n])
	})
})

describe("keep_prior", () => {
	/** A bot that remembers each send, so a test reads the keep a post named; `listCadenceSec` 0 posts each change at once. */
	function keeping(listCadenceSec = 0n) {
		const c = chain()
		const sent: PostArgs[] = []
		const post = c.ports.post
		c.ports.post = async (a, ack) => {
			sent.push(a)
			return post(a, ack)
		}
		const logs: Record<string, unknown>[] = []
		c.ports.log = (event, f) => logs.push({ event, ...f })
		const bot = new Poster(c.ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec })
		return { ...c, sent, logs, bot, keep: () => sent.at(-1)?.keepPrior }
	}
	const combined = (pool: bigint[], births: bigint[] = []) => combineRoots(root(pool), root(births))
	const births = (leaves: bigint[] | null) => async () => ({ leaves, counts: { ...NO_BIRTHS, pending: leaves ? 0 : 1 } })

	it("names the record's root for a known addition or a re-post, and 0 for a removal from either list", async () => {
		for (const cadence of [0n, 600n]) {
			const t = keeping(cadence)
			expect((await t.bot.tick()).post).toBe(true)
			expect(t.keep()).toBe(0n)
			t.s.aztecTime += 600n
			t.advance(root(set2), set2)
			expect((await t.bot.tick()).post).toBe(true)
			expect([t.keep(), t.s.record.priorRoot]).toEqual([combined(set1), combined(set1)])
			// A re-post of the same lists names its record, and the contract keeps the prior already live.
			t.advance(t.s.chainRoot, t.s.aspLeaves)
			expect((await t.bot.tick(true)).post).toBe(true)
			expect([t.keep(), t.s.record.priorRoot]).toEqual([combined(set2), combined(set1)])
			const b = [aspLeaf(70n)]
			t.ports.birthLeaves = births(b)
			t.s.aztecTime += 600n
			t.advance(t.s.chainRoot, t.s.aspLeaves)
			expect((await t.bot.tick()).post).toBe(true)
			expect([t.keep(), t.s.record.priorRoot]).toEqual([combined(set2), combined(set2)])
			// Removals post at once, cadence or not, and retire.
			t.ports.birthLeaves = births([])
			t.advance(t.s.chainRoot, t.s.aspLeaves)
			expect((await t.bot.tick()).post).toBe(true)
			expect([t.keep(), t.s.record.priorRoot]).toEqual([0n, 0n])
			t.advance(root(set1), set1)
			expect((await t.bot.tick()).post).toBe(true)
			expect([t.keep(), t.s.record.priorRoot, t.s.record.sequence]).toEqual([0n, 0n, 6n])
		}
	})

	it("reads a send as landed only when the record at its sequence holds its roots and lengths", async () => {
		const t = keeping()
		expect((await t.bot.tick()).post).toBe(true)
		const post = t.ports.post
		t.ports.post = async (a, ack) => {
			const sent = await post(a, ack)
			// Another post with other lists took the same sequence, as after a rewind.
			t.s.record = { ...t.s.record, poolRoot: root(set3), root: combined(set3) }
			return sent
		}
		t.advance(root(set2), set2)
		expect(await t.bot.tick()).toMatchObject({ post: true, landed: null })
		expect(t.logs.findLast((l) => l.event === "posted")).not.toHaveProperty("priorRoot")
	})

	it("names 0 over a record whose lists it does not know, as after a restart", async () => {
		for (const cadence of [0n, 600n]) {
			const t = keeping(cadence)
			expect((await t.bot.tick()).post).toBe(true)
			// A fresh process whose feed already serves an addition never saw the record's lists.
			const fresh = new Poster(t.ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: cadence })
			t.advance(root(set2), set2)
			expect((await fresh.tick()).post).toBe(true)
			expect([t.keep(), t.s.record.priorRoot]).toEqual([0n, 0n])
		}
	})

	it("holds a change over lists a rewind made unknown for at most the cadence from the tip, naming 0 when it drops a label, and a known addition naming the record", async () => {
		const rewound = async () => {
			const t = keeping(600n)
			expect((await t.bot.tick()).post).toBe(true)
			t.s.aztecTime = 1_600n
			t.advance(root(set2), set2)
			expect((await t.bot.tick()).post).toBe(true)
			const r2 = t.s.record
			t.s.aztecTime = 2_300n
			t.advance(root(set3), set3)
			expect((await t.bot.tick()).post).toBe(true)
			// The rewind brings back record 2 and the chain's time.
			t.s.record = r2
			t.s.aztecTime = 1_700n
			return { t, r2 }
		}
		// The feed drops label 2 from record 2, which this process cannot see.
		const unknown = await rewound()
		const dropped = [1n, 3n].map(aspLeaf)
		unknown.t.advance(root(dropped), dropped)
		expect(await unknown.t.bot.tick()).toEqual({ post: false, reason: "list_held" })
		unknown.t.s.aztecTime = 1_730n + 599n
		expect(await unknown.t.bot.tick()).toEqual({ post: false, reason: "list_held" })
		unknown.t.s.aztecTime = 1_730n + 600n
		expect((await unknown.t.bot.tick()).post).toBe(true)
		expect([unknown.t.keep(), unknown.t.s.record.sequence, unknown.t.s.record.priorRoot]).toEqual([0n, 3n, 0n])

		// Once it reads record 2's lists again, an addition waits the same cadence and keeps record 2's root.
		const { t, r2 } = await rewound()
		t.advance(root(set2), set2)
		expect((await t.bot.tick()).post).toBe(false)
		const added = [...set2, aspLeaf(9n)]
		t.advance(root(added), added)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
		t.s.aztecTime = 1_730n + 599n
		expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
		t.s.aztecTime = 1_730n + 600n
		expect((await t.bot.tick()).post).toBe(true)
		expect([t.keep(), t.s.record.sequence, t.s.record.priorRoot]).toEqual([r2.root, 3n, r2.root])
	})

	it("over a pool list it does not know beside a zero birth root, posts a pool change while births are pending, naming 0", async () => {
		const t = keeping(600n)
		expect((await t.bot.tick()).post).toBe(true)
		// A fresh process never saw the record's lists, and a birth is not judged yet.
		const fresh = new Poster(t.ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n, listCadenceSec: 600n })
		t.ports.birthLeaves = births(null)
		const dropped = [1n].map(aspLeaf)
		t.advance(root(dropped), dropped)
		expect((await fresh.tick()).post).toBe(true)
		expect([t.keep(), t.s.record.poolRoot, t.s.record.birthRoot]).toEqual([0n, root(dropped), 0n])
	})

	it("posts at once, naming 0, a held addition that a later feed turns into a removal", async () => {
		const t = keeping(600n)
		expect((await t.bot.tick()).post).toBe(true)
		t.s.aztecTime += 600n
		t.advance(root(set2), set2)
		expect((await t.bot.tick()).post).toBe(true)
		t.advance(root(set3), set3)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
		const swapped = [1n, 3n, 4n].map(aspLeaf)
		t.advance(root(swapped), swapped)
		expect((await t.bot.tick()).post).toBe(true)
		expect([t.keep(), t.s.record.poolRoot, t.s.record.priorRoot]).toEqual([0n, root(swapped), 0n])
	})

	it("posts a pool removal while a birth is pending, with the record's birth list, and holds an addition for the scan", async () => {
		const t = keeping()
		const b = [aspLeaf(70n)]
		t.ports.birthLeaves = births(b)
		t.advance(root(set2), set2)
		expect((await t.bot.tick()).post).toBe(true)
		t.ports.birthLeaves = births(null)
		t.advance(root(set3), set3)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "births_pending" })
		t.advance(root(set1), set1)
		expect((await t.bot.tick()).post).toBe(true)
		expect([t.s.record.poolRoot, t.s.record.birthRoot, t.keep()]).toEqual([root(set1), root(b), 0n])
		expect(t.logs.filter((l) => l.event === "births_pending").map((l) => l.removal)).toEqual([undefined, true])
	})

	it("posts a known pool removal when the birth scan throws, with the record's birth list, and fails the tick for an addition", async () => {
		const t = keeping()
		const b = [aspLeaf(70n)]
		t.ports.birthLeaves = births(b)
		t.advance(root(set2), set2)
		expect((await t.bot.tick()).post).toBe(true)
		t.ports.birthLeaves = async () => Promise.reject(new Error("births read failed"))
		t.advance(root(set3), set3)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "error" })
		t.advance(root(set1), set1)
		expect((await t.bot.tick()).post).toBe(true)
		expect([t.s.record.poolRoot, t.s.record.birthRoot, t.keep()]).toEqual([root(set1), root(b), 0n])
		expect(t.logs.filter((l) => l.event === "births_pending").map((l) => [l.error, l.removal])).toEqual([["client Error", true]])
	})

	// Fails if a list longer than one tree holds reaches the tree build, which throws before any post, removals included.
	it("posts a known pool removal with the record's birth list when the scan returns more leaves than one tree holds", async () => {
		const t = keeping()
		const b = [aspLeaf(70n)]
		t.ports.birthLeaves = births(b)
		t.advance(root(set2), set2)
		expect((await t.bot.tick()).post).toBe(true)
		t.ports.birthLeaves = births(Array.from({ length: 2 ** MAX_SUBTREE_DEPTH + 1 }, (_, i) => BigInt(i + 1)))
		t.advance(root(set3), set3)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "error" })
		t.advance(root(set1), set1)
		expect((await t.bot.tick()).post).toBe(true)
		expect([t.s.record.poolRoot, t.s.record.birthRoot, t.keep()]).toEqual([root(set1), root(b), 0n])
		expect(t.logs.filter((l) => l.event === "births_pending").map((l) => l.removal)).toEqual([true])
	})

	it("halts a removal over lists it does not know beside a birth root while a birth is pending, and posts it once the scan judges them", async () => {
		const t = keeping()
		const b = [aspLeaf(70n)]
		t.ports.birthLeaves = births(b)
		t.advance(root(set2), set2)
		expect((await t.bot.tick()).post).toBe(true)
		// Known limit: a fresh process cannot tell a removal from a change, and has no birth list to post beside it.
		const fresh = new Poster(t.ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n })
		t.ports.birthLeaves = births(null)
		t.advance(root(set1), set1)
		expect(await fresh.tick()).toEqual({ post: false, reason: "births_pending" })
		t.ports.birthLeaves = births(b)
		expect((await fresh.tick()).post).toBe(true)
		expect([t.s.record.poolRoot, t.s.record.birthRoot, t.keep()]).toEqual([root(set1), root(b), 0n])
	})
})

describe("record signing (D7 timed)", () => {
	const BINDING = { chainId: 31337n, rollupVersion: 1n, registry: `0x${"0a".repeat(31)}01` as const }
	const SIGNER = {
		privateKey: `0x${"5e".repeat(31)}01` as const,
		binding: BINDING,
		cadenceSec: 300n,
		windowSec: 600n,
		inclusionMarginSec: 144n,
		checkpointLagSec: 60n,
	}
	/** Another account's post of these lists over the record as it stands, as `post_root` lands it. */
	const theirs = (t: ReturnType<typeof chain>, pool: bigint[], birth: bigint[]) => {
		const sizes = { poolSize: BigInt(pool.length), birthSize: BigInt(birth.length) }
		const roots = { poolRoot: root(pool), birthRoot: birth.length === 0 ? 0n : root(birth) }
		const at = { l1Block: t.s.l1.number, rootTime: t.s.l1.timestamp, keepPrior: 0n }
		t.s.record = recordAfter(t.s.record, { sequence: t.s.record.sequence + 1n, ...roots, ...sizes, ...at })
	}
	/** Another process on the same chain and feed, as after a restart, with its own signer. */
	const restarted = (ports: Ports) => {
		const signed: SignedRecord[] = []
		const bot = new Poster(ports, new SnapshotBook(), {
			self: SELF,
			inclusionMarginSec: 144n,
			signer: new RecordSigner(SIGNER, (r) => signed.push(r)),
		})
		return { bot, signed }
	}
	const signing = (listCadenceSec = 0n, stopping?: () => boolean) => {
		const c = chain()
		const lines: Record<string, unknown>[] = []
		c.ports.log = (event, f) => {
			c.s.logs.push(event)
			lines.push({ event, ...f })
		}
		let posts = 0
		const post = c.ports.post
		c.ports.post = (a, sent) => {
			posts++
			return post(a, sent)
		}
		const signed: SignedRecord[] = []
		const latest = new LatestRecord()
		const book = new SnapshotBook()
		const signer = new RecordSigner(SIGNER, (r) => {
			latest.put(r)
			signed.push(r)
		})
		const bot = new Poster(c.ports, book, {
			self: SELF,
			inclusionMarginSec: 144n,
			listCadenceSec,
			signer,
			...(stopping ? { stopping } : {}),
		})
		const route = (path: string) => respond("GET", path, book, latest)
		return { ...c, bot, signed, lines, route, posts: () => posts, last: () => signed.at(-1)?.signed.record }
	}

	it("serves each signature at the record route while an addition is held, and as another account's poster", async () => {
		const t = signing(600n)
		const served = () => parseSignedAspLists(JSON.parse(t.route("/v1/records/latest").body))
		expect((await t.bot.tick()).post).toBe(true)
		expect(served()).toEqual(t.signed.at(-1))
		// An addition signs at once and waits out the cadence; /v1/snapshots/latest still serves the posted lists.
		t.advance(root(set2), set2)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
		expect(served().lists.pool).toEqual(set2)
		expect(parseAspSnapshot(JSON.parse(t.route("/v1/snapshots/latest").body)).poolLeaves).toEqual(set1)
		// Another account posts, so this process never holds a snapshot of what it signs.
		t.s.poster = 0xbadn
		const births = [aspLeaf(70n)]
		t.ports.birthLeaves = async () => ({ leaves: births, counts: NO_BIRTHS })
		t.advance(root(set3), set3)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect(t.signed).toHaveLength(3)
		expect(served()).toEqual(t.signed.at(-1))
		// The registry holds no birth yet, so neither does the record.
		expect(served().lists).toEqual({ pool: set3, birth: [] })
	})

	it("carries the registry's birth list: a birth only once the registry holds it, a pool change at once", async () => {
		const t = signing()
		expect((await t.bot.tick()).post).toBe(true)
		const births = [aspLeaf(70n)]
		t.ports.birthLeaves = async () => ({ leaves: births, counts: NO_BIRTHS })
		t.s.aztecTime += 30n
		// The tick posts the birth, and signs nothing new: the registry's lists have not moved.
		expect((await t.bot.tick()).post).toBe(true)
		expect([t.signed.length, t.last()!.birthRoot]).toEqual([1, 0n])
		t.s.aztecTime += 30n
		await t.bot.tick()
		expect([t.signed.length, t.signed.at(-1)!.lists.birth, t.last()!.birthRoot]).toEqual([2, births, t.s.record.birthRoot])
		// A pool change signs at once over the registry's births, a new pending birth beside it or not.
		t.ports.birthLeaves = async () => ({ leaves: null, counts: { ...NO_BIRTHS, pending: 1 } })
		t.advance(root(set2), set2)
		await t.bot.tick()
		expect([t.signed.at(-1)!.lists.pool, t.signed.at(-1)!.lists.birth]).toEqual([set2, births])
	})

	it("signs nothing, and says why, while it holds no birth list for the registry's birth root", async () => {
		const t = signing()
		t.ports.birthLeaves = async () => ({ leaves: [aspLeaf(70n)], counts: NO_BIRTHS })
		expect((await t.bot.tick()).post).toBe(true)
		expect(t.s.record.birthRoot).not.toBe(0n)
		// Restarted with other tokens: its scan builds another birth root than the registry's, and it posts no other.
		t.ports.birthLeaves = async () => ({ leaves: [aspLeaf(71n)], counts: NO_BIRTHS })
		t.s.poster = 0xbadn
		const other = restarted(t.ports)
		t.s.aztecTime += 30n
		expect(await other.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect(other.signed).toEqual([])
		expect(t.lines.filter((l) => l.event === "record_unsigned").at(-1)).toMatchObject({
			reason: "births_unheld",
			birthRoot: t.s.record.birthRoot,
		})
		// The scan the registry holds lets it sign again.
		t.ports.birthLeaves = async () => ({ leaves: [aspLeaf(70n)], counts: NO_BIRTHS })
		await other.bot.tick()
		expect(other.signed.map((r) => r.lists.birth)).toEqual([[aspLeaf(70n)]])
	})

	// A restart can find an older birth the last process never saw, and at a full list build another one of the same
	// length; it must post that list and sign again, not halt.
	it("after a restart that builds another full birth list than the registry's, posts its own and signs it", async () => {
		const t = signing()
		t.ports.birthLeaves = async () => ({ leaves: [aspLeaf(70n), aspLeaf(71n)], counts: NO_BIRTHS })
		expect((await t.bot.tick()).post).toBe(true)
		const swapped = [aspLeaf(69n), aspLeaf(70n)].sort((a, b) => (a < b ? -1 : 1))
		t.ports.birthLeaves = async () => ({ leaves: swapped, counts: NO_BIRTHS })
		const other = restarted(t.ports)
		t.s.aztecTime += 30n
		expect((await other.bot.tick()).post).toBe(true)
		expect([t.s.record.birthRoot, t.s.record.birthSize]).toEqual([root(swapped), 2n])
		t.s.aztecTime += 30n
		await other.bot.tick()
		expect(other.signed.at(-1)?.lists.birth).toEqual(swapped)
	})

	// Fails if a birth list at the registry's birth root but another length stands in for the registry's.
	it("signs nothing over a birth root another account posted at another length", async () => {
		const t = signing()
		t.ports.birthLeaves = async () => ({ leaves: [aspLeaf(70n)], counts: NO_BIRTHS })
		expect((await t.bot.tick()).post).toBe(true)
		t.s.aztecTime += 30n
		await t.bot.tick()
		const signed = t.signed.length
		t.advance(root(set2), set2)
		const { birthRoot, birthSize } = t.s.record
		t.reset(0xbadn)
		const at = { l1Block: t.s.l1.number, rootTime: t.s.l1.timestamp, keepPrior: 0n }
		const pool = { poolRoot: root(set2), poolSize: BigInt(set2.length) }
		t.s.record = recordAfter(t.s.record, { sequence: t.s.record.sequence + 1n, ...pool, birthRoot, birthSize: birthSize + 1n, ...at })
		expect(await t.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect(t.signed).toHaveLength(signed)
		expect(t.lines.filter((l) => l.event === "record_unsigned").at(-1)).toMatchObject({ reason: "births_unheld", birthRoot })
	})

	// Fails if the birth list last built stands in for the registry's: a new birth rebuilds it, and a pool change after
	// it then waits for that birth's post.
	it("signs a pool change over the registry's births after a new birth, while it holds no lists the registry names", async () => {
		const t = signing()
		const births = [aspLeaf(70n)]
		t.ports.birthLeaves = async () => ({ leaves: births, counts: NO_BIRTHS })
		expect((await t.bot.tick()).post).toBe(true)
		// Restarted with the pool moved on and its posts failing, it never holds the lists the registry names.
		const other = restarted(t.ports)
		t.ports.post = async () => {
			throw new Error("down")
		}
		t.advance(root(set2), set2)
		await other.bot.tick()
		t.ports.birthLeaves = async () => ({ leaves: [...births, aspLeaf(71n)], counts: NO_BIRTHS })
		t.s.aztecTime += 30n
		await other.bot.tick()
		t.advance(root(set3), set3)
		await other.bot.tick()
		expect(other.signed.at(-1)?.lists).toEqual({ pool: set3, birth: births })
	})

	// Fails without the births this process posted: by then the list it last built is another account's.
	it("signs another account's new pool over the births this process posted, after another list between", async () => {
		const t = signing()
		expect((await t.bot.tick()).post).toBe(true)
		const births = [aspLeaf(70n)]
		t.ports.birthLeaves = async () => ({ leaves: births, counts: NO_BIRTHS })
		t.s.aztecTime += 30n
		expect((await t.bot.tick()).post).toBe(true)
		// Another account takes the poster's role and posts a later birth list, which a tick builds from its scan.
		const later = [aspLeaf(70n), aspLeaf(71n)].sort((a, b) => (a < b ? -1 : 1))
		t.reset(0xbadn)
		theirs(t, set1, later)
		t.ports.birthLeaves = async () => ({ leaves: later, counts: NO_BIRTHS })
		t.s.aztecTime += 30n
		expect(await t.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect(t.signed.at(-1)?.lists).toEqual({ pool: set1, birth: later })
		// It then posts the first births again under a new pool, and a new birth is unjudged.
		t.advance(root(set2), set2)
		theirs(t, set2, births)
		t.ports.birthLeaves = async () => ({ leaves: null, counts: { ...NO_BIRTHS, pending: 1 } })
		expect(await t.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect(t.signed.at(-1)?.lists).toEqual({ pool: set2, birth: births })
	})

	// Fails if the birth list it built, held back by the cadence, counts for nothing once another account posts it.
	it("signs over a birth list it built and held, once another account posts that list", async () => {
		const t = signing(600n)
		const first = [aspLeaf(70n)]
		t.ports.birthLeaves = async () => ({ leaves: first, counts: NO_BIRTHS })
		expect((await t.bot.tick()).post).toBe(true)
		const built = [aspLeaf(70n), aspLeaf(71n)].sort((a, b) => (a < b ? -1 : 1))
		t.ports.birthLeaves = async () => ({ leaves: built, counts: NO_BIRTHS })
		t.s.aztecTime += 30n
		expect(await t.bot.tick()).toEqual({ post: false, reason: "list_held" })
		// Another account takes the poster's role and posts those births; then the pool changes, and a birth is unjudged.
		t.reset(0xbadn)
		theirs(t, set1, built)
		t.advance(root(set2), set2)
		t.ports.birthLeaves = async () => ({ leaves: null, counts: { ...NO_BIRTHS, pending: 1 } })
		expect(await t.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect(t.signed.at(-1)?.lists).toEqual({ pool: set2, birth: built })
	})

	it("signs no pool list of another length under a posted root, poster or not, and downloads the feed again", async () => {
		const t = signing()
		expect((await t.bot.tick()).post).toBe(true)
		// After a restart the feed serves the root itself as the whole list: it builds to the same root.
		t.s.aspLeaves = [root(set1)]
		t.s.aztecTime += 300n
		t.s.l1 = { number: 30n, hash: "0x0b", timestamp: 1_150n }
		for (const poster of [SELF, 0xbadn]) {
			t.s.poster = poster
			const other = restarted(t.ports)
			expect(await other.bot.tick()).toEqual({ post: false, reason: "size_mismatch" })
			expect(other.signed).toEqual([])
			const fetches = t.s.fetches
			expect(await other.bot.tick()).toEqual({ post: false, reason: "size_mismatch" })
			expect(t.s.fetches).toBe(fetches + 1)
		}
	})

	it("signs its own observation at the tip's time, as another account's poster too, and never the registry's prior", async () => {
		const t = signing()
		expect((await t.bot.tick()).post).toBe(true)
		expect(t.last()).toMatchObject({ root: combineRoots(root(set1), 0n), priorRoot: 0n, l1Block: 10n, rootTime: 900n })
		expect(t.signed[0]!.signed.signedAt).toBe(1_000n)
		// The registry's record now names a prior this process never signed, and another account posts.
		t.s.record = { ...t.s.record, priorRoot: 0x77n }
		t.s.poster = 0xbadn
		t.s.aztecTime += 300n
		t.s.l1 = { number: 11n, hash: "0x0b", timestamp: 1_200n }
		expect(await t.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect([t.signed.length, t.last()!.priorRoot, t.last()!.l1Block]).toEqual([2, 0n, 11n])
		expect([t.last()!.sequence, t.posts()]).toEqual([t.s.record.sequence, 1])
		// A pool change signs at once, over the registry's births and not the scan's, and keeps the last signed root as its
		// prior over an addition.
		t.ports.birthLeaves = async () => ({ leaves: [aspLeaf(70n)], counts: NO_BIRTHS })
		t.advance(root(set2), set2)
		expect(await t.bot.tick()).toEqual({ post: false, reason: "not_poster" })
		expect([t.last()!.root, t.last()!.priorRoot]).toEqual([combineRoots(root(set2), 0n), combineRoots(root(set1), 0n)])
		expect([t.signed.at(-1)!.lists.birth, t.posts()]).toEqual([[], 1])
	})

	it("fails a tick whose birth read rejects at the births step, with a reason or none, signer or not", async () => {
		for (const reason of [undefined, new Error("down")]) {
			const t = signing()
			t.ports.birthLeaves = async () => Promise.reject(reason)
			expect(await t.bot.tick()).toEqual({ post: false, reason: "error" })
			expect(t.lines.filter((l) => l.event === "tick_failed").map((l) => l.step)).toEqual(["births"])
			// The signer reads the registry's birth list, which a failed scan leaves in hand.
			expect(t.signed.map((r) => r.lists.birth)).toEqual([[]])
		}
		const { ports } = chain()
		ports.birthLeaves = async () => Promise.reject(undefined)
		expect(await new Poster(ports, new SnapshotBook(), { self: SELF, inclusionMarginSec: 144n }).tick()).toEqual({
			post: false,
			reason: "error",
		})
	})

	// Fails if the signature waits for the birth scan while the registry's births are in hand without it: a scan that
	// outlasts the window's margin then costs the tick its signature.
	it("signs before the birth scan when it holds the registry's births, and keeps that signature when the scan fails", async () => {
		const t = signing()
		const served = () => parseSignedAspLists(JSON.parse(t.route("/v1/records/latest").body))
		let fail: (e: unknown) => void = () => {}
		t.ports.birthLeaves = () =>
			new Promise((_, reject) => {
				fail = reject
			})
		const tick = t.bot.tick()
		await vi.waitFor(() => expect(t.signed).toHaveLength(1))
		expect(served()).toEqual(t.signed[0])
		// The failed scan fails the tick at the births step, as it would have, and posts nothing.
		fail(new Error("down"))
		expect(await tick).toEqual({ post: false, reason: "error" })
		expect(t.lines.filter((l) => l.event === "tick_failed").map((l) => l.step)).toEqual(["births"])
		expect([t.posts(), t.signed.length]).toEqual([0, 1])
		expect(served()).toEqual(t.signed[0])
	})

	// Fails if a tick asks the signer twice or after the scan with the births in hand, or if the try before the scan logs
	// the births as unheld.
	it("asks the signer once a tick: after the scan with no births in hand, before it with them", async () => {
		const t = signing()
		const births = [aspLeaf(70n)]
		t.ports.birthLeaves = async () => ({ leaves: births, counts: NO_BIRTHS })
		expect((await t.bot.tick()).post).toBe(true)
		const order: string[] = []
		const observe = RecordSigner.prototype.observe
		const spy = vi.spyOn(RecordSigner.prototype, "observe").mockImplementation(function (this: RecordSigner, ...a) {
			order.push("sign")
			return observe.apply(this, a)
		})
		t.ports.birthLeaves = async () => {
			order.push("scan")
			return { leaves: births, counts: NO_BIRTHS }
		}
		try {
			// Restarted, it holds nothing the registry names until the scan.
			const other = restarted(t.ports)
			t.s.aztecTime += 30n
			await other.bot.tick()
			const unheld = t.lines.filter((l) => l.reason === "births_unheld")
			expect([order, other.signed.map((r) => r.lists.birth), unheld]).toEqual([["scan", "sign"], [births], []])
			// Now in hand, a pool change signs before the scan.
			order.length = 0
			t.advance(root(set2), set2)
			await other.bot.tick()
			expect([order, other.signed.length]).toEqual([["sign", "scan"], 2])
			// An unchanged tick before the cadence asks the signer once, before the scan, and signs nothing new.
			order.length = 0
			t.s.aztecTime += 30n
			await other.bot.tick()
			expect([order, other.signed.length]).toEqual([["sign", "scan"], 2])
		} finally {
			spy.mockRestore()
		}
	})

	// Fails if the signature after the scan ignores a teardown begun during the scan.
	it("signs nothing after a scan during which teardown began, with no births in hand before it", async () => {
		let stop = false
		const t = signing(0n, () => stop)
		const births = [aspLeaf(70n)]
		t.s.poster = 0xbadn
		theirs(t, set1, births)
		t.ports.birthLeaves = async () => {
			stop = true
			return { leaves: births, counts: NO_BIRTHS }
		}
		await t.bot.tick()
		expect(t.signed).toEqual([])
	})

	it("signs nothing once teardown has begun", async () => {
		let stop = false
		const t = signing(0n, () => stop)
		// Before the signature, which no longer waits for the birth scan when the registry's births are in hand.
		const ceiling = t.ports.l1PublishBlock
		t.ports.l1PublishBlock = async (tip) => {
			stop = true
			return ceiling(tip)
		}
		await t.bot.tick()
		expect(t.signed).toEqual([])
	})

	it("signs no set matched on an earlier tick", async () => {
		const t = signing(600n)
		expect((await t.bot.tick()).post).toBe(true)
		// Ethereum moved, but the API still serves the old set: the held set at its old block is all the tick has.
		t.s.aztecTime += 400n
		t.s.chainRoot = root(set2)
		t.s.l1 = { number: 12n, hash: "0x0c", timestamp: 1_300n }
		await t.bot.tick()
		expect(t.signed).toHaveLength(1)
	})
})
