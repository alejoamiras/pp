import { tv } from "tailwind-variants/lite"
import { formatAmount, plainAmount } from "./format"

const amount = tv({
	base: "font-bold tabular-nums",
	variants: {
		size: { row: "text-base", total: "text-2xl tracking-[-0.02em]" },
		// An exact amount can outgrow a phone's row, so it wraps rather than scroll the page. The two
		// whitespace classes never meet: the lite variant joins classes without resolving conflicts.
		exact: { false: "whitespace-nowrap", true: "[overflow-wrap:anywhere]" },
	},
})

interface Props {
	/** Base units; never negative. */
	value: bigint
	decimals: number
	/** Already sanitised by the data layer when it comes from a chain. */
	symbol: string
	/** Fraction digits shown from 0.01 up; smaller amounts keep two significant digits. */
	places?: number
	/** Every digit, never cut: for an amount beside an action that sends or claims it. */
	exact?: boolean
	size?: "row" | "total"
	/** A word after the symbol, such as "private". */
	qualifier?: string
}

export function Amount({ value, decimals, symbol, places = 2, exact = false, size = "row", qualifier }: Props) {
	return (
		<span className={amount({ size, exact })}>
			{exact ? plainAmount(value, decimals) : formatAmount(value, decimals, places)}
			<small className="ml-1 text-cap font-semibold tracking-normal text-ink-3">
				{qualifier ? `${symbol} ${qualifier}` : symbol}
			</small>
		</span>
	)
}
