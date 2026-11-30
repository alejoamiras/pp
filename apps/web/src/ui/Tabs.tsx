interface Tab<K extends string> {
	key: K
	label: string
}

/** The page's own sections as a row of toggle buttons; the current one carries `aria-current="page"`. */
export function Tabs<K extends string>({
	tabs,
	current,
	onSelect,
	label,
}: {
	tabs: readonly Tab<K>[]
	current: K | null
	onSelect(key: K): void
	label: string
}) {
	return (
		<nav aria-label={label} className="flex gap-1 rounded-full border border-rim bg-glass p-1 backdrop-blur-glass">
			{tabs.map((t) => (
				<button
					key={t.key}
					type="button"
					aria-current={t.key === current ? "page" : undefined}
					onClick={() => onSelect(t.key)}
					className="cursor-pointer rounded-full px-3 py-1.5 text-meta font-semibold text-ink-2 aria-[current=page]:bg-action aria-[current=page]:text-action-ink focus-visible:outline-2 focus-visible:outline-ink"
				>
					{t.label}
				</button>
			))}
		</nav>
	)
}

/**
 * A connected account: what it is, its name on the page when it has one, then the short address.
 * Square-cornered like `AccountTag`, since only labels are round.
 */
interface PillProps {
	name: string
	value: string
	title?: string
	/** The wallet's own name, then the account's; both wallet-claimed text, interpolated only. */
	wallet?: string
	alias?: string
}

export function ConnectionPill({ name, value, title, wallet, alias }: PillProps) {
	return (
		<span
			className="inline-flex min-w-0 items-center gap-1.5 rounded-control border border-rim bg-glass px-2.5 py-[7px] font-mono text-xs leading-none font-medium backdrop-blur-glass"
			title={title}
		>
			<span className="font-sans font-semibold text-ink-3">{name}</span>
			{wallet ? <span className="max-w-[12ch] truncate font-sans text-ink-3">{wallet}</span> : null}
			{alias ? <span className="max-w-[16ch] truncate font-sans font-semibold text-ink-2">{alias}</span> : null}
			{value}
		</span>
	)
}
