import { aspLeaf, buildLeanImt } from "@pp/bridge-spec"
import { MAX_ROOT_AGE, parseAspSnapshot } from "@pp/label-paths"
import { describe, expect, it } from "vitest"
import { type BlockSource, selectBlock } from "./l1"
import { respond, SnapshotBook, serve } from "./server"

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
	rootTime: 0n,
})

describe("snapshot routes", () => {
	it("serve only what this process holds, uncached, and nothing but GET", async () => {
		const book = new SnapshotBook()
		expect(respond("GET", "/v1/snapshots/latest", book).status).toBe(404)
		book.hold(snapshot(3n), 0n)
		book.hold(snapshot(4n), 0n)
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
		book.hold(snapshot(5n), 0n)
		book.setCurrent({ sequence: 5n, poolRoot: 0n, birthRoot: 0n, poolSize: 0n, birthSize: 0n, rootTime: 0n })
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
		book.hold(snapshot(4n), 0n)
		book.setCurrent(record(4n))
		// Sequence 5 is held and posted, but the read after its checkpoint failed: 4 is still current.
		book.hold(snapshot(5n), 0n)
		expect(book.servesLatest(5n)).toBe(false)
		book.setCurrent(record(5n))
		expect(book.servesLatest(5n)).toBe(true)
		// A record of the same roots whose birth list has another length is not this snapshot's.
		const birthLeaves = [aspLeaf(9n)]
		const births = { ...snapshot(6n), birthRoot: buildLeanImt(birthLeaves).root, birthLeaves }
		book.hold(births, 0n)
		book.setCurrent({ ...record(6n), birthRoot: births.birthRoot, birthSize: 2n })
		expect(book.servesLatest(6n)).toBe(false)
		expect(book.body(6n)).toBeUndefined()
		// Nor is one of the same lengths under another birth root.
		book.hold(births, 0n)
		book.setCurrent({ ...record(6n), birthRoot: 7n, birthSize: 1n })
		expect(book.body(6n)).toBeUndefined()
		// A record this process holds no body for points /latest at nothing, even once a body arrives under it.
		book.setCurrent(record(7n))
		book.hold(snapshot(7n), 0n)
		expect([book.servesLatest(7n), respond("GET", "/v1/snapshots/latest", book).status]).toEqual([false, 404])
	})

	it("says /latest serves nothing while a second send with other lists is held at the current sequence", () => {
		const book = new SnapshotBook()
		book.hold(snapshot(8n), 0n)
		book.setCurrent(record(8n))
		const other = [aspLeaf(9n)]
		book.hold({ ...snapshot(8n), poolRoot: buildLeanImt(other).root, poolLeaves: other }, 0n)
		expect([book.servesLatest(8n), respond("GET", "/v1/snapshots/latest", book).status]).toEqual([false, 404])
	})

	it("keeps the later root time when a send repeats the lists of one held at its sequence", () => {
		const book = new SnapshotBook()
		book.hold(snapshot(2n), 500n)
		book.hold(snapshot(2n), 100n)
		// A record past 2 leaves 2 to its age: 100 s would already have dropped it.
		book.prune(100n + MAX_ROOT_AGE + 1n, 3n)
		expect(book.has(2n)).toBe(true)
	})

	it("keeps a body while a spend can still land on its record, and the record's and a pending send's at any age", () => {
		const now = 10_000n
		const book = new SnapshotBook()
		const rootTimes = [now - MAX_ROOT_AGE - 1n, now - MAX_ROOT_AGE, now - 1n, 0n, 0n]
		for (const [i, t] of rootTimes.entries()) book.hold(snapshot(BigInt(i + 1)), t)
		// 4 is the record; 5 was held for a send that has not reached its checkpoint.
		book.setCurrent(record(4n))
		book.prune(now, 4n)
		const status = (n: string) => respond("GET", `/v1/snapshots/${n}`, book).status
		expect(["1", "2", "3", "4", "5", "latest"].map(status)).toEqual([404, 200, 200, 200, 200, 200])
		book.prune(now + MAX_ROOT_AGE, 4n)
		expect(["2", "3", "4", "5"].map(status)).toEqual([404, 404, 200, 200])
		expect(parseAspSnapshot(JSON.parse(book.body("latest")!)).sequence).toBe(4n)
	})

	it("takes a body's root time from the record that matches it", () => {
		const book = new SnapshotBook()
		book.hold(snapshot(2n), 1_150n)
		book.setCurrent({ ...record(2n), rootTime: 1_270n })
		book.setCurrent({ ...record(3n), poolRoot: 7n })
		book.prune(1_270n + MAX_ROOT_AGE, 3n)
		expect(book.body(2n)).toBeDefined()
		book.prune(1_271n + MAX_ROOT_AGE, 3n)
		expect(book.body(2n)).toBeUndefined()
	})

	it("keeps a body's later root time when an older send at its sequence matches after a reorg", () => {
		const book = new SnapshotBook()
		book.hold(snapshot(2n), 1_270n)
		book.setCurrent({ ...record(2n), rootTime: 1_270n })
		book.setCurrent({ ...record(2n), rootTime: 1_150n })
		book.setCurrent({ ...record(3n), poolRoot: 7n })
		book.prune(1_270n + MAX_ROOT_AGE, 3n)
		expect(book.body(2n)).toBeDefined()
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
