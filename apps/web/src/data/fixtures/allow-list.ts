/**
 * The fixture allow list: one posted record and its snapshot. Its leaves are the labels themselves
 * (the real tree hashes each), and its roots are stand-ins that are 0 for an empty list, as real ones;
 * the record's root stands in for the hash of both and is 0 only once cleared. It keeps no prior root.
 * A check answers at once and builds no tree, so its path is a placeholder.
 */
import type { AspSnapshot, LabelCheck, LabelState, RootRecord } from "../stack-types"
import { AllowListError, BridgeFailure } from "../errors"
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
			record: {
				sequence: a.sequence,
				root: 0n,
				priorRoot: 0n,
				poolRoot: 0n,
				birthRoot: 0n,
				l1Block: 0n,
				rootTime: 0n,
				poolSize: 0n,
				birthSize: 0n,
			},
			snapshot: { sequence: a.sequence, poolRoot: 0n, birthRoot: 0n, poolLeaves: [], birthLeaves: [] },
		}
	const poolRoot = rootOf(a.pool)
	const birthRoot = rootOf(a.birth)
	return {
		record: {
			sequence: a.sequence,
			root: rootOf([poolRoot, birthRoot]),
			priorRoot: 0n,
			poolRoot,
			birthRoot,
			l1Block: a.l1Block,
			rootTime: a.rootTime,
			poolSize: BigInt(a.pool.length),
			birthSize: BigInt(a.birth.length),
		},
		snapshot: {
			sequence: a.sequence,
			poolRoot,
			birthRoot,
			poolLeaves: [...a.pool],
			birthLeaves: [...a.birth].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)),
		},
	}
}

/**
 * `@pp/label-paths`' `LabelPathCache.check` over the fixture lists: roots compared, then the label's leaf in
 * either list, the birth list first.
 */
function checkIn({ record: r, snapshot: s }: Posted, label: bigint): LabelCheck {
	if (s.poolRoot !== r.poolRoot || s.birthRoot !== r.birthRoot) return { state: "STALE_ROOT" }
	const index = [s.birthLeaves.indexOf(label), s.poolLeaves.indexOf(label)].find((i) => i >= 0)
	return index === undefined ? { state: "ABSENT" } : { state: "ACTIVE", path: { index, depth: 1, siblings: [] } }
}

/** The state a checked spend sees now, at the latest Aztec block; a cleared record carries no list, so it reads as stale. */
export function fixtureLabelState(w: World, label: bigint): LabelState {
	const now = posted(w)
	return noListCode(now.record) ? "STALE_ROOT" : checkIn(now, label).state
}

/** Posts a new record that adds every pending shield's label to the birth tree. */
export function approveBirths(w: World): void {
	w.update((s) => {
		const a = s.allowList
		a.birth = [...a.birth, ...a.pendingBirths.filter((l) => !a.birth.includes(l))]
		a.pendingBirths = []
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

/** Sets the registry's birth intake to zero, or back. */
export function pauseIntake(w: World, paused: boolean): void {
	w.update((s) => {
		s.allowList.intakePaused = paused
	})
}

/** The stack ports' intake read before the handoff. */
export function assertIntakeOpen(w: World, code: "INTAKE_PAUSED" | "PAYMENT_PAUSED" = "INTAKE_PAUSED"): void {
	if (w.s.allowList.intakePaused) throw new BridgeFailure(code)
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
