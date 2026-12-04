/**
 * The page's margins: each note, and each label at each value it holds, draws its own once, from the platform's
 * cryptographic generator, and keeps it until the page reloads, so a plan shown and the plan its submit makes agree.
 */
import { cryptoDraw, margins } from "@pp/bridge-core/batch"
import type { DataSource } from "./source"

/** Margins over `draw`, one per note and one per label at each value (`margins`). */
export function pageMargins(draw: () => number): DataSource["margins"] {
	const notes = margins(draw)
	const labels = margins(draw)
	return { note: (commitment) => notes(commitment.toString()), label: (label, value) => labels(`${label}:${value}`) }
}

export const PAGE_MARGINS = pageMargins(cryptoDraw)

/** The grid a margin rounds to: 0.01 of a token, or one base unit for a token with fewer than 2 decimals. */
export const marginUnit = (decimals: number): bigint => 10n ** BigInt(Math.max(decimals - 2, 0))
