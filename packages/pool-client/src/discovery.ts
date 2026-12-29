import type { Hex, Transport } from "viem"

/** A pass's own head stays recorded unless 1024 other heads are served before it ends; a dropped head costs a rescan. */
const HEADS_KEPT = 1024

/** The latest {@link HEADS_KEPT} heads an endpoint answered `eth_blockNumber` with. */
export type ServedHeads = { readonly has: (n: bigint) => boolean; readonly add: (n: bigint) => void }

export function servedHeads(): ServedHeads {
	const heads = new Set<bigint>()
	return {
		has: (n) => heads.has(n),
		add: (n) => {
			heads.delete(n)
			heads.add(n)
			if (heads.size > HEADS_KEPT) heads.delete(heads.values().next().value as bigint)
		},
	}
}

/** The head viem's `getBlockNumber` reads from `answer`, or none where that read throws. */
export function headOf(answer: unknown): bigint | undefined {
	try {
		return BigInt(answer as string)
	} catch {
		return undefined
	}
}

/** `inner`, with every head it serves added to `heads`, read as viem reads it so the SDK's head is always the one recorded. */
export function recordingHeads(inner: Transport, heads: ServedHeads): Transport {
	return (args) => {
		const t = inner(args)
		const request = (async (r: { method: string }, options?: unknown) => {
			const answer = await (t.request as (r: unknown, o?: unknown) => Promise<unknown>)(r, options)
			const head = r.method === "eth_blockNumber" ? headOf(answer) : undefined
			if (head !== undefined) heads.add(head)
			return answer
		}) as typeof t.request
		return { ...t, request }
	}
}

/** The parts of an SDK session a discovery pass uses. */
export type Discovering = {
	readonly noteManager: { getSyncCursor(): Hex; setSyncCursor(blockNumber: Hex): void }
	readonly session: { discoverNotes(): Promise<unknown> }
}

/**
 * Discovery passes, one at a time, each leaving the sync cursor at the deploy block or at a head the endpoint
 * served. When a pass leaves it anywhere else, even by failing, the cursor goes back to where that pass started,
 * and the next pass rescans from there. A pass asked for while another runs starts once that one ends.
 */
export function discoverer(sdk: Discovering, heads: ServedHeads): () => Promise<void> {
	let queue: Promise<unknown> = Promise.resolve()
	return () => {
		const pass = queue.then(async () => {
			const before = sdk.noteManager.getSyncCursor()
			try {
				await sdk.session.discoverNotes()
			} finally {
				if (!heads.has(BigInt(sdk.noteManager.getSyncCursor()))) sdk.noteManager.setSyncCursor(before)
			}
		})
		queue = pass.catch(() => undefined)
		return pass
	}
}
