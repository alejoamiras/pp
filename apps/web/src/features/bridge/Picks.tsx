import type { ReactNode } from "react"
import { useApp } from "../../app/context"
import type { BatchPick } from "../../data/bridge-machine"
import { pickBadge } from "../../data/model"
import { Amount, LabelChip, StateBadge, type Tone } from "../../ui"

/** Each picked note's label, from the notes the main form's Submit froze. */
export function usePickLabels(): (note: bigint) => bigint | undefined {
	const { bridge } = useApp()
	const picked = bridge.subject?.picked ?? []
	return (note) => picked.find((n) => n.commitment === note)?.label
}

/** One picked note: its label and amount, then `children`; `badge` is its state, `null` for none. */
export function PickRow({
	pick,
	badge = pickBadge(pick),
	children,
}: {
	pick: BatchPick
	badge?: { text: string; tone: Tone } | null
	children?: ReactNode
}) {
	const { source } = useApp()
	const label = usePickLabels()(pick.note)
	return (
		<li
			data-testid="pick-row"
			data-note={pick.note.toString()}
			data-state={pick.state}
			className="grid gap-2 rounded-row border border-edge bg-glass-2 px-3 py-2.5"
		>
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				{label !== undefined ? <LabelChip label={label} /> : <span className="text-meta text-ink-3">Pool note</span>}
				<Amount value={pick.amount} decimals={source.deployment.decimals} symbol={source.deployment.symbol} />
			</div>
			{badge ? (
				<div>
					<StateBadge tone={badge.tone}>{badge.text}</StateBadge>
				</div>
			) : null}
			{children}
		</li>
	)
}

/** The notes of one bridge, read-only, each in its state; `extra` adds a pick's own controls under it. */
export function PickRows({ picks, extra }: { picks: readonly BatchPick[]; extra?: (p: BatchPick) => ReactNode }) {
	return (
		<ul className="grid gap-2" aria-label="Notes in this bridge">
			{picks.map((p) => (
				<PickRow key={p.note.toString()} pick={p}>
					{extra?.(p)}
				</PickRow>
			))}
		</ul>
	)
}
