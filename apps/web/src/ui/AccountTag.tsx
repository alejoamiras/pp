import { shortHex } from "./format"

/** A person's head and shoulders: the account mark. A label carries a glyph instead, never this. */
function PersonMark() {
	return (
		<svg viewBox="0 0 16 16" width={14} height={14} fill="currentColor" aria-hidden="true" data-person="">
			<circle cx="8" cy="5" r="3" />
			<path d="M2.5 14c0-3 2.5-5 5.5-5s5.5 2 5.5 5z" />
		</svg>
	)
}

interface Props {
	/** The account's name on the page (`accountName`): untrusted text, interpolated only. */
	name: string
	address: string
}

/**
 * An account, as "name · 0x12…ab" in a square-cornered tag with the person mark. Labels are round chips
 * with a glyph (`LabelChip`), so the two never share a shape or a mark.
 */
export function AccountTag({ name, address }: Props) {
	return (
		<span
			className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-tag border border-edge bg-glass-2 px-1.5 py-[3px] text-ui leading-[1.2]"
			title={address}
			data-account={address}
		>
			<span className="text-ink-3">
				<PersonMark />
			</span>
			<span className="truncate font-semibold text-ink">{name}</span>
			<span className="text-ink-3" aria-hidden="true">
				·
			</span>
			<span className="font-mono whitespace-nowrap text-ink-3">{shortHex(address)}</span>
		</span>
	)
}
