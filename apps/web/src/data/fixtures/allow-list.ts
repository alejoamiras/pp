/**
 * The fixture allow list: one posted record and its snapshot. Its leaves are the labels themselves
 * (the real tree hashes each), and its pool root is a stand-in that is 0 for an empty list, as a real one;
 * the record's root stands in for the registry's hash of it and is 0 only once cleared. It keeps no prior
 * root. A check answers at once and builds no tree, so its path is a placeholder.
 */
import type { AspSnapshot, LabelCheck, LabelState, RootRecord } from "../stack-types"
import { AllowListError } from "../errors"
import { noListCode } from "../list-post"
import { BN254_P } from "../parse"
import type { AllowListPort } from "../ports"
import type { World } from "./world"

const rootOf = (leaves: readonly bigint[]) => (leaves.length === 0 ? 0n : (leaves.reduce((a, b) => a * 31n + b, 7n) % (BN254_P - 1n)) + 1n)

interface Posted {
	record: RootRecord
	snapshot: AspSnapshot
}

function posted(w: World): Posted {
	const a = w.s.allowList
	if (a.cleared)
		return {
			record: { sequence: a.sequence, root: 0n, priorRoot: 0n, poolRoot: 0n, l1Block: 0n, rootTime: 0n, poolSize: 0n },
			snapshot: { sequence: a.sequence, poolRoot: 0n, poolLeaves: [] },
		}
	const poolRoot = rootOf(a.pool)
	return {
		record: {
			sequence: a.sequence,
			root: rootOf([poolRoot]),
			priorRoot: 0n,
			poolRoot,
			l1Block: a.l1Block,
			rootTime: a.rootTime,
			poolSize: BigInt(a.pool.length),
		},
		snapshot: { sequence: a.sequence, poolRoot, poolLeaves: [...a.pool] },
	}
}

/** `@pp/label-paths`' `LabelPathCache.check` over the fixture list: roots compared, then the label's leaf in the list. */
function checkIn({ record: r, snapshot: s }: Posted, label: bigint): LabelCheck {
	if (s.poolRoot !== r.poolRoot) return { state: "STALE_ROOT" }
	const index = s.poolLeaves.indexOf(label)
	return index < 0 ? { state: "ABSENT" } : { state: "ACTIVE", path: { index, depth: 1, siblings: [] } }
}

/** The state a checked spend sees now, at the latest Aztec block; a cleared record carries no list, so it reads as stale. */
export function fixtureLabelState(w: World, label: bigint): LabelState {
	const now = posted(w)
	return noListCode(now.record) ? "STALE_ROOT" : checkIn(now, label).state
}

/** Posts a new record of the same lists, now: after a reset, it is the next post. */
export function postList(w: World): void {
	w.update((s) => {
		const a = s.allowList
		a.cleared = false
		a.sequence++
		a.rootTime = w.aztecTime()
		a.l1Block = BigInt(s.l1Block)
	})
}

/** The registry's poster is replaced: the record is cleared at the next sequence until the next post. */
export function resetAllowList(w: World): void {
	w.update((s) => {
		s.allowList.cleared = true
		s.allowList.sequence++
	})
}

export function fixtureAllowList(w: World): AllowListPort {
	return {
		current: async () => ({ record: posted(w).record, nowSec: w.aztecTime() }),
		// The snapshot is the world's list now, which a view read before a post no longer names.
		check: async (view, label) => {
			const none = noListCode(view.record)
			if (none) throw new AllowListError(none)
			return checkIn({ ...posted(w), record: view.record }, label)
		},
		// The fixture world serves no ASP record: its private send is not the sealed one.
		checkRecord: async () => ({
			view: { record: posted(w).record, nowSec: w.aztecTime() },
			result: { ok: false, refusal: "unchecked" },
		}),
		onProgress: () => () => {},
		cancel() {},
		checkAgain: () => true,
		// Its checks read the world's lists at once, so there is nothing to load and no load to wait for.
		load: async () => ({ ended: Promise.resolve(false) }),
		loaded: async () => ({ view: { record: posted(w).record, nowSec: w.aztecTime() }, loads: 0 }),
		nextLoad: async () => null,
		forget() {},
	}
}
