import { combineRoots } from "@pp/bridge-spec"
import { describe, expect, it } from "vitest"
import type { TickResult } from "./loop"
import { IDLE_TICK_MS, Runner } from "./runner"

describe("the runner", () => {
	it("ticks on a new block, on post-now and when idle, replies to post-now, and announces ready once", async () => {
		let block = 5
		let now = 0
		let serving = false
		const ticks: boolean[] = []
		const emitted: object[] = []
		let result: TickResult = { post: false, reason: "unchanged" }
		const r = new Runner({
			tick: async (postNow) => {
				ticks.push(postNow)
				return result
			},
			blockNumber: async () => block,
			readiness: () => (serving ? { url: "http://127.0.0.1:9", port: 9, poster: "0x0b", birthIntake: "0x0c" } : null),
			emit: (e) => emitted.push(e),
			now: () => now,
		})

		await r.step()
		await r.step()
		expect(ticks).toEqual([false])
		block = 6
		serving = true
		await r.step()
		await r.step()
		expect(ticks).toEqual([false, false])
		expect(emitted).toEqual([{ event: "ready", url: "http://127.0.0.1:9", port: 9, poster: "0x0b", birthIntake: "0x0c" }])

		r.postNow(1)
		await r.step()
		// The reply is the record read after the post, whose prior `post_root` derived; never one rebuilt from the arguments.
		const args = { sequence: 2n, poolRoot: 3n, birthRoot: 0n, l1Block: 4n, rootTime: 5n, poolSize: 6n, birthSize: 0n, keepPrior: 9n }
		const landed = { sequence: 2n, poolRoot: 3n, birthRoot: 0n, l1Block: 4n, rootTime: 5n, root: combineRoots(3n, 0n), priorRoot: 9n }
		result = { post: true, args, landed: { ...landed, poolSize: 6n, birthSize: 0n } }
		r.postNow(2)
		await r.step()
		result = { post: true, args, landed: null }
		r.postNow(3)
		await r.step()
		expect(ticks).toEqual([false, false, true, true, true])
		expect(emitted.slice(1)).toEqual([
			{ event: "post-now", id: 1, ok: false, reason: "unchanged" },
			{
				event: "post-now",
				id: 2,
				ok: true,
				record: {
					sequence: "2",
					root: combineRoots(3n, 0n).toString(),
					priorRoot: "9",
					poolRoot: "3",
					birthRoot: "0",
					l1Block: "4",
					rootTime: "5",
					poolSize: "6",
					birthSize: "0",
				},
			},
			{ event: "post-now", id: 3, ok: false, reason: "landed_unread" },
		])

		now += IDLE_TICK_MS
		await r.step()
		expect(ticks).toHaveLength(6)
		// The idle wait counts again from that tick.
		await r.step()
		expect(ticks).toHaveLength(6)
	})

	it("starts no tick once stopped, a stop that came while the block number was read included", async () => {
		let stopped = false
		const ticks: boolean[] = []
		const r = new Runner({
			tick: async (postNow) => {
				ticks.push(postNow)
				return { post: false, reason: "unchanged" }
			},
			blockNumber: async () => {
				stopped = true
				return 7
			},
			readiness: () => null,
			emit: () => {},
			now: () => 0,
			stopped: () => stopped,
		})
		r.postNow(1)
		await r.step()
		expect(ticks).toEqual([])
	})
})
