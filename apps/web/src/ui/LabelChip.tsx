import { tv } from "tailwind-variants/lite"
import { labelHex, shortHex } from "./format"
import { Glyph } from "./Glyph"

const chip = tv({
	base: "inline-flex items-center gap-[7px] rounded-full border border-edge bg-glass-2 py-[3px] pr-2.5 pl-[3px] font-mono text-ui leading-[1.2] font-medium whitespace-nowrap",
	variants: { ghost: { true: "border-dashed" } },
})

interface Props {
	/** The label as a field element. Funds with no label show no chip at all. */
	label: bigint
	/** Dashed outline: the label is promised here but has not arrived. */
	ghost?: boolean
}

/** A label, shortened, with its glyph: the glyph is seeded from the full value, so two labels that shorten alike still look different. */
export function LabelChip({ label, ghost = false }: Props) {
	const hex = labelHex(label)
	return (
		<span className={chip({ ghost })} title={hex} data-label={hex}>
			<span className="grid size-[22px] place-items-center rounded-full bg-id-bg text-id">
				<Glyph seed={hex} />
			</span>
			{shortHex(hex)}
		</span>
	)
}
