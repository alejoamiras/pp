/** The canary's ragequit sweep: every label the wallet counted, burned to zero in exact chunks. */
import { ragequitChunks } from "@pp/bridge-core"
import type { LabelRow } from "../token"
import { until } from "./l2"

const total = (vs: readonly bigint[]) => vs.reduce((s, v) => s + v, 0n)

export type SweepIo = {
	/** The values of the holder's `label` notes. */
	values(label: bigint): Promise<bigint[]>
	/** Burns exactly `amount` of `label`'s notes; returns once the burn landed. */
	burn(label: bigint, amount: bigint): Promise<void>
}

/** Each label's balance summed over its rows, for the labels that hold any. */
export function countedByLabel(rows: readonly LabelRow[]): Map<bigint, bigint> {
	const counted = new Map<bigint, bigint>()
	for (const r of rows) if (r.balance > 0n) counted.set(r.label, (counted.get(r.label) ?? 0n) + r.balance)
	return counted
}

/**
 * Burns each label's counted balance in exact chunks. The balances come from one wallet read and each
 * label's notes from another, so a notes read is used only once it totals what is left of its label's
 * count: one that disagrees is read again, never taken as the label being done.
 * @throws CanaryError `NOTES_NOT_SYNCED` when a label's notes never total its count; `RPC_INCONSISTENT`
 * when a landed burn never leaves them
 */
export async function sweepLabels(
	io: SweepIo,
	counted: ReadonlyMap<bigint, bigint>,
	o: { reads?: number; pauseMs?: number } = {},
): Promise<void> {
	for (const [label, balance] of counted) {
		let left = balance
		let burned: bigint | undefined
		for (;;) {
			const want = left
			const notes = await until(
				() => io.values(label),
				(vs) => total(vs) === want,
				burned === undefined ? "NOTES_NOT_SYNCED" : "RPC_INCONSISTENT",
				burned === undefined
					? `a label's notes never totalled the ${balance} the wallet counted`
					: `a landed burn of ${burned} never left the notes`,
				o.reads,
				o.pauseMs,
			)
			if (left === 0n) break
			burned = ragequitChunks(notes)[0] as bigint
			await io.burn(label, burned)
			left -= burned
		}
	}
}
