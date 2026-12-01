/** Characters a list row gives an amount, its symbol aside; every compact form fits it. */
const ROW_WIDTH = 8

/** No K: a whole part up to 999,999 fits the row grouped. */
const UNITS = [
	[10n ** 12n, "T"],
	[10n ** 9n, "B"],
	[10n ** 6n, "M"],
] as const
/** A thousand trillion: from it on, a row reads ">999T". */
const CEILING = 10n ** 15n

const trimZeros = (fraction: string): string => fraction.replace(/0+$/, "")
const joined = (whole: string, fraction: string): string => (fraction ? `${whole}.${fraction}` : whole)

/**
 * A base-unit amount for a list or balance row, never beside an action, which shows `plainAmount`. It is cut,
 * never rounded up: at 1 and above to max(2, 4 − whole digits) decimals, below 1 to four significant digits,
 * never past the token's decimals. Trailing zeros go and thousands are grouped. It then fits an 8-character
 * row without cutting a whole digit: a whole part too wide reads in M/B/T with up to two cut digits, and from
 * a thousand trillion on ">999T"; a non-zero amount the row cuts to nothing reads "<0.000001", never 0.
 *
 *   formatAmount(1_234_567_890_000n, 6) === "1.23M"
 *   formatAmount(12_345_670_000n, 6) === "12,345.6"
 *   formatAmount(1n, 18) === "<0.000001"
 *
 * `value` must be non-negative and `decimals` a non-negative integer.
 */
export function formatAmount(value: bigint, decimals: number): string {
	if (value === 0n) return "0"
	const unit = 10n ** BigInt(decimals)
	const whole = value / unit
	const digits = (value % unit).toString().padStart(decimals, "0")
	if (whole === 0n) {
		const places = Math.min(digits.search(/[1-9]/) + 4, decimals, ROW_WIDTH - 2)
		const shown = trimZeros(digits.slice(0, places))
		return shown ? `0.${shown}` : `<0.${"0".repeat(places - 1)}1`
	}
	const grouped = whole.toLocaleString("en-US")
	if (grouped.length > ROW_WIDTH) return compact(whole)
	const places = Math.min(Math.max(2, 4 - whole.toString().length), decimals, ROW_WIDTH - grouped.length - 1)
	return joined(grouped, trimZeros(digits.slice(0, Math.max(places, 0))))
}

/** A whole part too wide for its row, in the largest unit it reaches, with up to two cut digits. */
function compact(whole: bigint): string {
	if (whole >= CEILING) return ">999T"
	const [size, suffix] = UNITS.find(([size]) => whole >= size) ?? UNITS[2]
	const hundredths = (whole * 100n) / size
	return `${joined((hundredths / 100n).toString(), trimZeros((hundredths % 100n).toString().padStart(2, "0")))}${suffix}`
}

/** The exact amount as plain decimal text, for an input: no grouping, trailing fraction zeros dropped. */
export function plainAmount(value: bigint, decimals: number): string {
	if (decimals === 0) return value.toString()
	const divisor = 10n ** BigInt(decimals)
	const fraction = (value % divisor).toString().padStart(decimals, "0").replace(/0+$/, "")
	return fraction ? `${value / divisor}.${fraction}` : `${value / divisor}`
}

/** A field element as 32-byte hex: the one spelling the glyph is seeded from. */
export function labelHex(label: bigint): string {
	return `0x${label.toString(16).padStart(64, "0")}`
}

/** `0x2f9c…a41e`: enough to tell labels apart at a glance; the glyph and the full value disambiguate. */
export function shortHex(hex: string, head = 4, tail = 4): string {
	const body = hex.startsWith("0x") ? hex.slice(2) : hex
	if (body.length <= head + tail + 1) return `0x${body}`
	return `0x${body.slice(0, head)}…${body.slice(-tail)}`
}
