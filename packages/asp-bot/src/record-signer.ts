import { registryRoot } from "@pp/bridge-spec"
import {
	type AspRecordBindingV2,
	type AspRecordV2,
	aspRecordDigestV2,
	MAX_OBSERVATION_LAG,
	type SignedAspRecordV2,
} from "@pp/bridge-spec/aztec/asp-record"
import type { Hex } from "viem"
import { privateKeyToAddress, sign } from "viem/accounts"
import type { L1Block } from "./decide"
import { scheduleSec, signingSchedule } from "./schedule"

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

/**
 * The ASP key and its schedule. `windowSec` is the registry's: a client's anchor may be at most that long after a
 * signature. The schedule must leave a signature usable: a cadence of tip time, plus the inclusion margin a client's
 * transaction needs, plus how far the checkpointed tip trails the blocks clients anchor to, stays under the window.
 */
export type SignerConfig = {
	privateKey: Hex
	binding: AspRecordBindingV2
	cadenceSec: bigint
	windowSec: bigint
	inclusionMarginSec: bigint
	checkpointLagSec: bigint
}

/** A bot config's signing settings, numbers as JSON carries them; an absent cadence or lag takes its default. */
export type SignerSettings = {
	privateKey: Hex
	chainId: number
	rollupVersion: number
	registry: Hex
	windowSec: number
	inclusionMarginSec: number
	cadenceSec?: number | undefined
	checkpointLagSec?: number | undefined
}

/** `s` as the signer takes it, its schedule as `signingSchedule` reads it. Checks nothing; the signer does. */
export function signerConfig(s: SignerSettings): SignerConfig {
	return {
		privateKey: s.privateKey,
		binding: { chainId: BigInt(s.chainId), rollupVersion: BigInt(s.rollupVersion), registry: s.registry },
		windowSec: BigInt(s.windowSec),
		...signingSchedule(s),
	}
}

/** What a tick saw, the pool list matched at `e` itself: never a set matched on an earlier tick. */
export type Observation = {
	/** The pinned Aztec block's time, which the record is signed at. */
	aztecTime: bigint
	/** The registry's sequence at the tip; a verifier never reads it. */
	sequence: bigint
	e: L1Block
	pool: readonly bigint[]
	poolRoot: bigint
}

/** A signed record and the list behind its root, from which a client builds its label paths. */
export type SignedRecord = { signed: SignedAspRecordV2; lists: { pool: readonly bigint[] } }

export type SignOutcome = { signed: SignedRecord } | { skipped: "not_due" | "regressed" | "lag" | "late" }

/** What the caller calls each schedule setting, so a refusal names the setting to change. */
export type ScheduleNames = { cadence: string; margin: string; lag: string; window: string }

const OWN_NAMES: ScheduleNames = {
	cadence: "cadenceSec",
	margin: "inclusionMarginSec",
	lag: "checkpointLagSec",
	window: "windowSec",
}

/** @throws RangeError naming the first field out of range; for a schedule that leaves no time, its four numbers */
export function checkSignerConfig(c: SignerConfig, n: ScheduleNames = OWN_NAMES): void {
	if (!/^0x[0-9a-fA-F]{64}$/.test(c.privateKey) || BigInt(c.privateKey) === 0n || BigInt(c.privateKey) >= SECP256K1_N)
		throw new RangeError("privateKey must be a 32-byte secp256k1 key")
	if (c.windowSec < 1n || c.windowSec >= 1n << 32n) throw new RangeError(`windowSec must be in [1, 2^32): ${c.windowSec}`)
	if (c.cadenceSec < 1n) throw new RangeError(`cadenceSec must be positive: ${c.cadenceSec}`)
	if (c.inclusionMarginSec < 0n || c.checkpointLagSec < 0n)
		throw new RangeError("inclusionMarginSec and checkpointLagSec must not be negative")
	const sum = scheduleSec(c)
	if (sum >= c.windowSec)
		throw new RangeError(
			`${n.window} ${c.windowSec} must exceed ${n.cadence} ${c.cadenceSec} + ${n.margin} ${c.inclusionMarginSec} + ` +
				`${n.lag} ${c.checkpointLagSec} = ${sum}: lower ${n.cadence}, ${n.margin} or ${n.lag}, or use a ${n.window} above ${sum}`,
		)
}

const superset = (before: readonly bigint[], after: readonly bigint[]): boolean => {
	const kept = new Set(after)
	return before.every((leaf) => kept.has(leaf))
}

const detached = (s: SignedRecord): SignedRecord => ({
	signed: { ...s.signed, record: { ...s.signed.record } },
	lists: { pool: [...s.lists.pool] },
})

/**
 * Signs the bot's own observations on a cadence of Aztec tip time: the caller hands it the tip's sequence, and the
 * registry's prior never feeds a signature. The prior a record names is this process's last signed root, kept only
 * while the new list holds every leaf of that root's; 0 otherwise, and 0 after a restart. A re-signed unchanged root
 * keeps the prior its last signature named.
 */
export class RecordSigner {
	readonly address: Hex
	private last: SignedRecord | null = null

	constructor(
		private readonly c: SignerConfig,
		private readonly sink: (s: SignedRecord) => void,
	) {
		checkSignerConfig(c)
		this.address = privateKeyToAddress(c.privateKey)
	}

	/**
	 * Signs `o` when it is due: no signature yet, another root than the last, or a cadence since it. A tick that took
	 * `elapsedSec` so far, plus the inclusion margin and the checkpoint lag, must leave the window some time.
	 */
	async observe(o: Observation, elapsedSec: bigint): Promise<SignOutcome> {
		if (this.regresses(o)) return { skipped: "regressed" }
		const rootTime = o.e.timestamp
		if (rootTime > o.aztecTime || o.aztecTime - rootTime > MAX_OBSERVATION_LAG) return { skipped: "lag" }
		if (elapsedSec + this.c.inclusionMarginSec + this.c.checkpointLagSec >= this.c.windowSec) return { skipped: "late" }
		const root = registryRoot(o.poolRoot)
		const last = this.last?.signed
		if (last && last.record.root === root && o.aztecTime - last.signedAt < this.c.cadenceSec) return { skipped: "not_due" }
		const record: AspRecordV2 = {
			sequence: o.sequence,
			poolRoot: o.poolRoot,
			l1Block: o.e.number,
			rootTime,
			root,
			priorRoot: this.priorFor(root, o.pool),
		}
		const signature = await sign({
			hash: aspRecordDigestV2(this.c.binding, record, o.aztecTime),
			privateKey: this.c.privateKey,
			to: "hex",
		})
		const signed: SignedRecord = {
			signed: { record, signedAt: o.aztecTime, signature },
			lists: { pool: [...o.pool] },
		}
		this.last = signed
		// The priors this process signs next read `last`, and its caller logs what it returns: each holds its own copy.
		this.sink(detached(signed))
		return { signed: detached(signed) }
	}

	/** One Ethereum block has one time, and neither the block, its time nor the tip moves back. */
	private regresses(o: Observation): boolean {
		const last = this.last?.signed
		if (!last) return false
		const r = last.record
		return (
			o.e.number < r.l1Block ||
			o.e.timestamp < r.rootTime ||
			(o.e.number === r.l1Block && o.e.timestamp !== r.rootTime) ||
			o.aztecTime < last.signedAt
		)
	}

	private priorFor(root: bigint, pool: readonly bigint[]): bigint {
		const last = this.last
		if (!last || !superset(last.lists.pool, pool)) return 0n
		return last.signed.record.root === root ? last.signed.record.priorRoot : last.signed.record.root
	}
}
