/**
 * The page's margins: each note and label draws its own once, from the platform's cryptographic generator, and keeps
 * it until the page reloads, so a plan shown and the plan its submit makes agree. Notes and labels draw apart.
 */
import { cryptoDraw, margins } from "@pp/bridge-core/batch"

export const PAGE_MARGINS = { note: margins(cryptoDraw), label: margins(cryptoDraw) } as const

/** Every margin 1%: the fixture world's, so what it plans can be read off its notes and labels. */
export const FIXED_MARGINS = { note: margins(() => 0), label: margins(() => 0) } as const

/** The grid a margin rounds to: 0.01 of a token, or one base unit for a token with fewer than 2 decimals. */
export const marginUnit = (decimals: number): bigint => 10n ** BigInt(Math.max(decimals - 2, 0))
