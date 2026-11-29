import { describe, expect, test } from "vitest"
import { sanitizeWalletIcon, sanitizeWalletName, WALLET_ICON_MAX, WALLET_NAME_MAX } from "./display"

const PNG = "data:image/png;base64,"
const icon = (length: number) => `${PNG}${"A".repeat(length - PNG.length)}`

describe("a wallet's claimed icon and name", () => {
	test("an icon is a whole raster data URI no longer than the cap, as a string", () => {
		expect(sanitizeWalletIcon(icon(WALLET_ICON_MAX))).toBe(icon(WALLET_ICON_MAX))
		const refused = [
			icon(WALLET_ICON_MAX + 1),
			`https://wallet.example/#${PNG}AAAA`,
			`${PNG}AAAA"><img src=x>`,
			{ toString: () => `${PNG}AAAA` },
		]
		for (const raw of refused) expect(sanitizeWalletIcon(raw), String(raw).slice(0, 40)).toBeUndefined()
	})

	test("a name keeps at most its grapheme cap and its unit budget, cut with an ellipsis, and only visible text", () => {
		expect(sanitizeWalletName("w".repeat(WALLET_NAME_MAX + 12))).toBe(`${"w".repeat(WALLET_NAME_MAX)}…`)
		// A base and four astral marks are 9 units, so the 384-unit budget holds 42 of them.
		const heavy = `a${"\u{1D167}".repeat(4)}`
		expect(sanitizeWalletName(heavy.repeat(WALLET_NAME_MAX))).toBe(`${heavy.repeat(42)}…`)
		// An astral base and three astral marks are 8 units: 48 of them fill the budget exactly.
		const eight = `\u{1D400}${"\u{1D167}".repeat(3)}`
		expect(sanitizeWalletName(eight.repeat(WALLET_NAME_MAX))).toBe(eight.repeat(WALLET_NAME_MAX))
		expect(sanitizeWalletName("́̂")).toBe("")
	})
})
