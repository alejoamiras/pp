import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { clean, part } from "./noir-source"

// A transaction that reads the registry at its anchor must land within `SPEND_WINDOW` of it, or an old
// proof keeps announcing to a rotated intake or spending against a retired root. One helper sets that.

const AZTEC = join(import.meta.dirname, "../../../contracts/bridge/aztec")

/** Every production Noir file under the Aztec contracts, cleaned, by path relative to `AZTEC`. */
function production(): Map<string, string> {
	const files = readdirSync(AZTEC, { recursive: true, encoding: "utf8" }).filter(
		(f) => f.endsWith(".nr") && !/(^|\/)(tests?|target)(\/|\.nr$)/.test(f),
	)
	return new Map(files.map((f) => [f, clean(readFileSync(join(AZTEC, f), "utf8"))]))
}

describe("expiry", () => {
	test("is set only by expire_at_anchor, which a label check, shield and open_request call and pay_request does not", () => {
		const sources = production()
		const setters = [...sources].flatMap(([path, code]) => (code.match(/\bset_expiration_timestamp\b/g) ?? []).map(() => path))
		expect(setters).toEqual(["asp_registry/src/label_check.nr"])
		const labelCheck = sources.get("asp_registry/src/label_check.nr") ?? ""
		expect(part(labelCheck, "expire_at_anchor", "{")).toMatch(/\bset_expiration_timestamp\b/)
		expect(part(labelCheck, "fresh_root", "{")).toMatch(/\bexpire_at_anchor ?\( ?context ?\)/)

		const token = sources.get("labelled_token/src/main.nr") ?? ""
		const calls = (fn: string) => (part(token, fn, "{") ?? "").match(/\bexpire_at_anchor ?\( ?self\.context ?\)/g)?.length ?? 0
		expect(["shield", "open_request", "pay_request"].map(calls)).toEqual([1, 1, 0])
	})
})
