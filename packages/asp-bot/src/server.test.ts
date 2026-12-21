import { parseSignedAspLists, verifiedAspRecord } from "@pp/bridge-core/asp-record"
import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import type { AspRecordBindingV1 } from "@pp/bridge-spec/aztec/asp-record"
import { type AspSnapshot, combineRoots, parseAspSnapshot } from "@pp/label-paths"
import type { Hex } from "viem"
import { privateKeyToAddress } from "viem/accounts"
import { describe, expect, it } from "vitest"
import { type BlockSource, selectBlock } from "./l1"
import { type Observation, RecordSigner } from "./record-signer"
import { LatestRecord, respond, SnapshotBook, serve } from "./server"

const leaves = [1n, 2n, 3n].map(aspLeaf)
const snapshot = (sequence: bigint) => ({
	sequence,
	poolRoot: buildLeanImt(leaves).root,
	birthRoot: 0n,
	poolLeaves: leaves,
	birthLeaves: [],
})
const record = (sequence: bigint) => ({
	sequence,
	poolRoot: buildLeanImt(leaves).root,
	birthRoot: 0n,
	poolSize: 3n,
	birthSize: 0n,
})

describe("snapshot routes", () => {
	it("serve only what this process holds, uncached, and nothing but GET", async () => {
		const book = new SnapshotBook()
		expect(respond("GET", "/v1/snapshots/latest", book).status).toBe(404)
		book.hold(snapshot(3n))
		book.hold(snapshot(4n))
		book.setCurrent(record(4n))

		const ok = respond("GET", "/v1/snapshots/3?label=1", book)
		expect(ok.status).toBe(200)
		expect(parseAspSnapshot(JSON.parse(ok.body)).sequence).toBe(3n)
		expect(ok.headers).toEqual({
			"cache-control": "no-store",
			"access-control-allow-origin": "*",
			"cross-origin-resource-policy": "cross-origin",
			"content-type": "application/json",
		})
		expect(parseAspSnapshot(JSON.parse(respond("GET", "/v1/snapshots/latest", book).body)).sequence).toBe(4n)
		for (const path of [
			"/v1/snapshots/5",
			"/v1/snapshots/0",
			"/v1/snapshots/03",
			"/v1/snapshots/..%2Fx",
			"/",
			"/v1/snapshots",
			"/x/v1/snapshots/3",
			"/v1/snapshots/3x",
		]) {
			expect(respond("GET", path, book).status, path).toBe(404)
		}
		expect(respond("POST", "/v1/snapshots/latest", book).status).toBe(405)
		// `set_poster` clears the record at the next sequence: a body held there is a post that lost to the
		// reset, and the last post's body keeps serving older anchors.
		book.hold(snapshot(5n))
		book.setCurrent({ sequence: 5n, poolRoot: 0n, birthRoot: 0n, poolSize: 0n, birthSize: 0n })
		expect(["latest", "5", "4"].map((n) => respond("GET", `/v1/snapshots/${n}`, book).status)).toEqual([404, 404, 200])

		const live = await serve(book)
		try {
			const res = await fetch(`${live.url}/v1/snapshots/3`)
			expect(res.headers.get("cache-control")).toBe("no-store")
			expect(parseAspSnapshot(await res.json()).sequence).toBe(3n)
		} finally {
			await live.close()
		}
		await expect(live.close()).rejects.toThrow()
		// Another post landed under 3 with other roots: the held body lost its race.
		book.setCurrent({ ...record(3n), poolRoot: 7n })
		expect(respond("GET", "/v1/snapshots/3", book).status).toBe(404)
		// So did one under 4 with the same roots and another length, as after a reorg.
		book.setCurrent({ ...record(4n), poolSize: 2n })
		expect(respond("GET", "/v1/snapshots/4", book).status).toBe(404)
	})

	it("says /latest serves a post only once that post's own snapshot is current, not an older one", () => {
		const book = new SnapshotBook()
		book.hold(snapshot(4n))
		book.setCurrent(record(4n))
		// Sequence 5 is held and posted, but the read after its checkpoint failed: 4 is still current.
		book.hold(snapshot(5n))
		expect(book.servesLatest(5n)).toBe(false)
		book.setCurrent(record(5n))
		expect(book.servesLatest(5n)).toBe(true)
		// A record of the same roots whose birth list has another length is not this snapshot's.
		const birthLeaves = [aspLeaf(9n)]
		const births = { ...snapshot(6n), birthRoot: buildLeanImt(birthLeaves).root, birthLeaves }
		book.hold(births)
		book.setCurrent({ ...record(6n), birthRoot: births.birthRoot, birthSize: 2n })
		expect(book.servesLatest(6n)).toBe(false)
		expect(book.body(6n)).toBeUndefined()
		// Nor is one of the same lengths under another birth root.
		book.hold(births)
		book.setCurrent({ ...record(6n), birthRoot: 7n, birthSize: 1n })
		expect(book.body(6n)).toBeUndefined()
		// A record this process holds no body for points /latest at nothing, even once a body arrives under it.
		book.setCurrent(record(7n))
		book.hold(snapshot(7n))
		expect([book.servesLatest(7n), respond("GET", "/v1/snapshots/latest", book).status]).toEqual([false, 404])
	})

	it("says /latest serves nothing while a second send with other lists is held at the current sequence", () => {
		const book = new SnapshotBook()
		book.hold(snapshot(8n))
		book.setCurrent(record(8n))
		const other = [aspLeaf(9n)]
		book.hold({ ...snapshot(8n), poolRoot: buildLeanImt(other).root, poolLeaves: other })
		expect([book.servesLatest(8n), respond("GET", "/v1/snapshots/latest", book).status]).toEqual([false, 404])
	})

	it("keeps one body below the record per root, the newest, only while that root is the record's or the live prior", () => {
		const [A, B, C] = [
			[1n, 2n, 3n],
			[1n, 2n, 3n, 4n],
			[1n, 2n, 3n, 4n, 5n],
		].map((labels) => labels.map(aspLeaf))
		const of = (sequence: bigint, list: bigint[]) => ({ ...snapshot(sequence), poolRoot: buildLeanImt(list).root, poolLeaves: list })
		const rootOf = (list: bigint[]) => combineRoots(buildLeanImt(list).root, 0n)
		const current = (sequence: bigint, list: bigint[], priorRoot = 0n) => ({
			sequence,
			poolRoot: buildLeanImt(list).root,
			birthRoot: 0n,
			poolSize: BigInt(list.length),
			birthSize: 0n,
			root: rootOf(list),
			priorRoot,
		})
		const settle = (book: SnapshotBook, r: ReturnType<typeof current>) => {
			book.setCurrent(r)
			book.prune(r)
		}
		const status = (book: SnapshotBook) => (n: string) => respond("GET", `/v1/snapshots/${n}`, book).status

		// 3 re-posted B and kept A, two sequences back; 4 is a send not yet checkpointed. The record's own body serves B,
		// so B's older sequence goes.
		const book = new SnapshotBook()
		for (const [i, list] of [A, B, B, C].entries()) book.hold(of(BigInt(i + 1), list))
		settle(book, current(3n, B, rootOf(A)))
		expect(["1", "2", "3", "4", "latest"].map(status(book))).toEqual([200, 404, 200, 200, 200])
		// A retiring post drops at once every body below it, the prior's included.
		settle(book, current(4n, C))
		expect(["1", "2", "3", "4", "latest"].map(status(book))).toEqual([404, 404, 404, 200, 200])

		// A kept chain keeps one prior: the root two posts back goes.
		const chain = new SnapshotBook()
		for (const [i, list] of [A, B, C].entries()) chain.hold(of(BigInt(i + 1), list))
		settle(chain, current(3n, C, rootOf(B)))
		expect(["1", "2", "3"].map(status(chain))).toEqual([404, 200, 200])

		// The same leaves in alternating order keep two roots live at every post; the book still holds one body each.
		const flipped = [...A].reverse()
		const alternating = new SnapshotBook()
		for (const [i, list] of [A, flipped, A, flipped, A].entries()) alternating.hold(of(BigInt(i + 1), list))
		settle(alternating, current(5n, A, rootOf(flipped)))
		expect(["1", "2", "3", "4", "5"].map(status(alternating))).toEqual([404, 404, 404, 200, 200])
	})
})

describe("record route", () => {
	// A throwaway key from a public seed, for this test only.
	const KEY: Hex = "0x5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed0002"
	const BINDING: AspRecordBindingV1 = { chainId: 31337n, rollupVersion: 1n, registry: `0x${"0a".repeat(31)}02` }
	const WINDOW = 600n
	const T0 = 1_800_000_000n

	type Lists = { pool: bigint[]; birth: bigint[] }
	const lists = (pool: bigint[], birth: bigint[]): Lists => ({
		pool: pool.map(aspLeaf),
		birth: birth.map(aspLeaf).sort((a, b) => (a < b ? -1 : 1)),
	})
	const rootOf = (leaves: bigint[]) => (leaves.length ? buildLeanImt(leaves).root : 0n)
	const snapshotOf = (sequence: bigint, l: Lists): AspSnapshot => ({
		sequence,
		poolRoot: rootOf(l.pool),
		birthRoot: rootOf(l.birth),
		poolLeaves: l.pool,
		birthLeaves: l.birth,
	})
	/** Holds `l` at `sequence` and makes it what `/v1/snapshots/latest` serves. */
	const serveLists = (book: SnapshotBook, sequence: bigint, l: Lists) => {
		const s = snapshotOf(sequence, l)
		book.hold(s)
		book.setCurrent({ ...s, poolSize: BigInt(l.pool.length), birthSize: BigInt(l.birth.length) })
		return s
	}
	const observed = (l: Lists, at: bigint): Observation => ({
		aztecTime: at,
		sequence: 4n,
		e: { number: at, hash: `0x${"11".repeat(32)}`, timestamp: at - 24n },
		pool: l.pool,
		poolRoot: rootOf(l.pool),
		birth: l.birth,
	})
	function signing() {
		const latest = new LatestRecord(BINDING)
		const config = {
			privateKey: KEY,
			binding: BINDING,
			cadenceSec: 300n,
			windowSec: WINDOW,
			inclusionMarginSec: 144n,
			checkpointLagSec: 60n,
		}
		return { latest, signer: new RecordSigner(config, (r) => latest.put(r)) }
	}
	const get = (book: SnapshotBook, latest: LatestRecord | undefined, url = "/v1/records/latest") => respond("GET", url, book, latest)

	it("serves the signer's latest record beside the snapshot /latest serves, which the client's own checks accept", async () => {
		const A = lists([1n, 2n], [7n, 8n])
		const book = new SnapshotBook()
		serveLists(book, 4n, A)
		const { latest, signer } = signing()
		await signer.observe(observed(A, T0), 0n)
		await signer.observe(observed(A, T0 + 300n), 0n)
		const res = get(book, latest)
		expect(res.status).toBe(200)
		expect(res.headers).toEqual({
			"cache-control": "no-store",
			"access-control-allow-origin": "*",
			"cross-origin-resource-policy": "cross-origin",
			"content-type": "application/json",
		})
		const body = JSON.parse(res.body)
		expect(Object.keys(body)).toEqual(["version", "binding", "snapshot", "signed"])
		expect(body).toMatchObject({
			version: 1,
			binding: { chainId: "31337", rollupVersion: "1", registry: BINDING.registry },
			snapshot: "4",
		})
		expect(body.signed.signedAt).toBe((T0 + 300n).toString())
		// The client puts the record beside that snapshot's lists and checks both under the binding it pins.
		const s = parseAspSnapshot(JSON.parse(respond("GET", `/v1/snapshots/${body.snapshot}`, book).body))
		const x = parseSignedAspLists({
			version: 1,
			signed: body.signed,
			lists: { pool: s.poolLeaves.map(String), birth: s.birthLeaves.map(String) },
		})
		const binding = {
			chainId: BigInt(body.binding.chainId),
			rollupVersion: BigInt(body.binding.rollupVersion),
			registry: body.binding.registry,
		}
		const trust = { signer: privateKeyToAddress(KEY), windowSec: WINDOW, binding, marginSec: 0n }
		expect(verifiedAspRecord(x, trust, T0 + 300n).liveness.record.root).toBe(combineRoots(s.poolRoot, s.birthRoot))
		expect(() => verifiedAspRecord(x, { ...trust, binding: { ...binding, chainId: 1n } }, T0 + 300n)).toThrow()

		const live = await serve(book, 0, latest)
		try {
			const r = await fetch(`${live.url}/v1/records/latest`)
			expect([r.status, r.headers.get("cache-control"), await r.text()]).toEqual([200, "no-store", res.body])
		} finally {
			await live.close()
		}
	})

	it("answers 404 with no signer, before the first signature, and while /latest serves nothing", async () => {
		const A = lists([1n, 2n], [])
		const book = new SnapshotBook()
		const { latest, signer } = signing()
		expect(get(book, latest).status).toBe(404)
		serveLists(book, 4n, A)
		expect([get(book, undefined).status, get(book, latest).status]).toEqual([404, 404])
		await signer.observe(observed(A, T0), 0n)
		expect(get(book, latest).status).toBe(200)
		// `set_poster` cleared the record at the next sequence: /latest serves nothing, so neither does this route.
		book.setCurrent({ sequence: 5n, poolRoot: 0n, birthRoot: 0n, poolSize: 0n, birthSize: 0n })
		expect(get(book, latest).status).toBe(404)
	})

	it("answers 404 while the last record names other lists than /latest's snapshot, and serves it once they match", async () => {
		const [A, B] = [lists([1n, 2n], [7n]), lists([1n, 2n, 3n], [7n])]
		const book = new SnapshotBook()
		serveLists(book, 4n, A)
		const { latest, signer } = signing()
		await signer.observe(observed(A, T0), 0n)
		expect(get(book, latest).status).toBe(200)
		// The signer saw B before B's post landed: the lists its record names are not served yet.
		await signer.observe(observed(B, T0 + 10n), 0n)
		expect(get(book, latest).status).toBe(404)
		const b = serveLists(book, 5n, B)
		const body = JSON.parse(get(book, latest).body)
		expect([body.snapshot, body.signed.record.root]).toEqual(["5", combineRoots(b.poolRoot, b.birthRoot).toString()])
	})

	it("takes GET only, reads no query string, and answers no other path", async () => {
		const A = lists([1n], [])
		const book = new SnapshotBook()
		serveLists(book, 4n, A)
		const { latest, signer } = signing()
		await signer.observe(observed(A, T0), 0n)
		const ok = get(book, latest)
		expect(ok.status).toBe(200)
		expect(get(book, latest, "/v1/records/latest?label=1").body).toBe(ok.body)
		expect(respond("POST", "/v1/records/latest", book, latest)).toMatchObject({ status: 405, headers: { allow: "GET" } })
		for (const path of [
			"/v1/records",
			"/v1/records/",
			"/v1/records/1",
			"/v1/records/latest/",
			"/v1/records/latest/x",
			"/x/v1/records/latest",
		])
			expect(get(book, latest, path).status, path).toBe(404)
	})
})

describe("block selection", () => {
	it("takes the newest block at the tag whose time is not after Aztec's, within the walk-back bound", async () => {
		const blocks = Array.from({ length: 400 }, (_, i) => ({
			number: BigInt(i),
			hash: "0x01" as const,
			timestamp: 1_000n + 12n * BigInt(i),
		}))
		const tags: string[] = []
		const src: BlockSource = {
			head: async (tag) => {
				tags.push(tag)
				return blocks[399]!
			},
			at: async (n) => blocks[Number(n)]!,
		}
		expect((await selectBlock(src, "finalized", 1_000n + 12n * 390n + 5n, 1_000n))?.number).toBe(390n)
		expect((await selectBlock(src, "finalized", 1_000n + 12n * 399n, 1_000n))?.number).toBe(399n)
		expect(await selectBlock(src, "finalized", 1_000n + 12n * 142n, 1_000n)).toBeNull()
		expect(tags).toEqual(["finalized", "finalized", "finalized"])
	})

	it("stops at the genesis block: takes it when its time fits, and reads nothing below it", async () => {
		const blocks = Array.from({ length: 5 }, (_, i) => ({
			number: BigInt(i),
			hash: "0x01" as const,
			timestamp: 1_000n + 12n * BigInt(i),
		}))
		const read: bigint[] = []
		const src: BlockSource = {
			head: async () => blocks[4]!,
			at: async (n) => {
				read.push(n)
				return blocks[Number(n)]!
			},
		}
		expect((await selectBlock(src, "latest", 1_000n, 10n))?.number).toBe(0n)
		expect(await selectBlock(src, "latest", 999n, 10n)).toBeNull()
		expect(read.every((n) => n >= 0n)).toBe(true)
	})

	it("starts at the block that carried the tip's checkpoint, however many blocks follow it within the tip's time", async () => {
		// An automining chain: 100 transactions after block 50, all mined in the Aztec tip's second.
		const blocks = Array.from({ length: 151 }, (_, i) => ({
			number: BigInt(i),
			hash: "0x01" as const,
			timestamp: 1_000n + BigInt(Math.min(i, 50)),
		}))
		const src: BlockSource = { head: async () => blocks[150]!, at: async (n) => blocks[Number(n)]! }
		expect((await selectBlock(src, "latest", 1_050n, 50n))?.number).toBe(50n)
		expect((await selectBlock(src, "latest", 1_049n, 50n))?.number).toBe(49n)
		expect((await selectBlock(src, "latest", 1_050n, 150n))?.number).toBe(150n)
	})

	it("caps a finalized head too, and refuses a block answered at another height than asked, capped or walking back", async () => {
		const blocks = Array.from({ length: 151 }, (_, i) => ({
			number: BigInt(i),
			hash: "0x01" as const,
			timestamp: 1_000n + 12n * BigInt(i),
		}))
		const honest: BlockSource = { head: async () => blocks[150]!, at: async (n) => blocks[Number(n)]! }
		expect((await selectBlock(honest, "finalized", 1_000n + 12n * 150n, 100n))?.number).toBe(100n)
		// One height answered with the block above it.
		const lying = (asked: bigint): BlockSource => ({ ...honest, at: async (n) => blocks[Number(n) + (n === asked ? 1 : 0)]! })
		await expect(selectBlock(lying(100n), "finalized", 1_000n + 12n * 150n, 100n)).rejects.toThrow("asked for block 100, answered 101")
		await expect(selectBlock(lying(99n), "latest", 1_000n + 12n * 99n, 100n)).rejects.toThrow("asked for block 99, answered 100")
	})
})
