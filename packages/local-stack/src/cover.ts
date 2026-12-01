export type Clocks = {
	/** The newest Ethereum block's timestamp. */
	l1HeadTime(): Promise<bigint>
	/** The newest checkpointed Aztec block's timestamp. */
	aztecTipTime(): Promise<bigint>
}

/** The first block can land at the start of a slot Ethereum is already inside; the second opens the next slot. */
const MAX_MINES = 2

/**
 * Mines until the Aztec tip's time reaches Ethereum's head as read on entry, so a reader pinned to the
 * tip (one that cites the newest Ethereum block not after it) sees every Ethereum write made before the
 * call. The local network builds blocks only on demand and stamps each with the start of the slot that
 * holds the next Ethereum block (or of the slot after the last one built, when that is later), which can
 * precede blocks already mined. `mine` must return once its block is checkpointed, and nothing else may
 * mine meanwhile.
 * @returns how many blocks it mined
 * @throws Error when the tip still precedes the head after two blocks
 */
export async function coverEthereumHead(clocks: Clocks, mine: () => Promise<unknown>): Promise<number> {
	const head = await clocks.l1HeadTime()
	for (let mined = 0; ; mined++) {
		const tip = await clocks.aztecTipTime()
		if (tip >= head) return mined
		if (mined === MAX_MINES) throw new Error(`the Aztec tip at ${tip} still precedes Ethereum's head at ${head} after ${mined} blocks`)
		await mine()
	}
}
