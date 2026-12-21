import { useApp } from "../../app/context"
import { offersLabelSpends } from "../../data/capabilities"
import { labelView } from "../../data/labels"
import { StateBadge } from "../../ui"

/** What each label state means, so no state is read from its colour, and only of the spends the build offers. */
export function StateKey() {
	const spends = offersLabelSpends(useApp().source.deployment)
	const keys = (["ACTIVE", "ABSENT", "STALE_ROOT"] as const).map((s) => labelView(s, spends))
	return (
		<section aria-label="Label states" className="rounded-card border border-rim bg-glass px-3.5 py-3 text-meta text-ink-2">
			{/* The list sizes the badge column to its widest badge; each row subgrids it so every meaning starts at one edge. */}
			<ul className="grid gap-2 sm:grid-cols-[max-content_1fr] sm:gap-x-2.5">
				{keys.map((k) => (
					<li key={k.text} className="grid gap-1 sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-x-2.5">
						<span>
							<StateBadge tone={k.tone}>{k.text}</StateBadge>
						</span>
						<span>{k.meaning}</span>
					</li>
				))}
			</ul>
		</section>
	)
}
