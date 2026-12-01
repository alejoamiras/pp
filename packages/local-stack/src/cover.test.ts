import { describe, expect, test } from "vitest"
import { coverEthereumHead } from "./cover.ts"

const SLOT = 72n
const L1_STEP = 12n

/**
 * The local network's automine rule: a block takes the slot of the next Ethereum block, or the slot after
 * the last one built when that is no later, and is stamped with that slot's start; its propose and proof
 * each add an Ethereum block. Times count from genesis.
 */
function automine(l1Head: bigint, lastSlot: bigint) {
	const s = { l1Head, lastSlot, tip: lastSlot * SLOT, stamps: [] as bigint[] }
	const mine = async () => {
		const pending = s.l1Head + L1_STEP
		const slot = pending / SLOT > s.lastSlot ? pending / SLOT : s.lastSlot + 1n
		s.tip = slot * SLOT
		s.l1Head = (s.tip > pending ? s.tip : pending) + L1_STEP
		s.lastSlot = slot
		s.stamps.push(s.tip)
	}
	const clocks = { l1HeadTime: async () => s.l1Head, aztecTipTime: async () => s.tip }
	return { s, mine, clocks }
}

describe("coverEthereumHead", () => {
	// The boot that stalled: slot 18's block at 1296, the seed's last Ethereum block at 1416.
	test("a head inside a slot no block has opened takes a second block, since the first is stamped at that slot's start", async () => {
		const { s, mine, clocks } = automine(1416n, 18n)
		expect(await coverEthereumHead(clocks, mine)).toBe(2)
		expect(s.stamps).toEqual([1368n, 1440n])
	})

	test("a head whose next block opens a slot takes one block, and a covered head none", async () => {
		const aligned = automine(1428n, 18n)
		expect(await coverEthereumHead(aligned.clocks, aligned.mine)).toBe(1)
		expect(aligned.s.stamps).toEqual([1440n])
		const covered = automine(1296n, 18n)
		expect(await coverEthereumHead(covered.clocks, covered.mine)).toBe(0)
	})

	test("a tip that never reaches the head fails after two blocks", async () => {
		let mines = 0
		const clocks = { l1HeadTime: async () => 1416n, aztecTipTime: async () => 1296n }
		await expect(coverEthereumHead(clocks, async () => mines++)).rejects.toThrow(
			"the Aztec tip at 1296 still precedes Ethereum's head at 1416 after 2 blocks",
		)
		expect(mines).toBe(2)
	})
})
