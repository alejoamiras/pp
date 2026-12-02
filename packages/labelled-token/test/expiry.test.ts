import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { clean, part, topLevel } from "./noir-source"

// A transaction that reads the registry at its anchor must land within `SPEND_WINDOW` of it, or an old
// proof keeps announcing to a rotated intake or spending against a retired root. One helper sets that
// expiry; each function that reads at the anchor is named here with how it meets the rule.

const AZTEC = join(import.meta.dirname, "../../../contracts/bridge/aztec")
const LABEL_CHECK = "asp_registry/src/label_check.nr"
const TOKEN = "labelled_token/src/main.nr"

/** Every Noir source under the Aztec contracts, cleaned, by path relative to `AZTEC`. */
function sources(): Map<string, string> {
	const files = readdirSync(AZTEC, { recursive: true, encoding: "utf8" })
		.map((f) => f.replaceAll("\\", "/"))
		.filter((f) => f.endsWith(".nr") && !f.includes("/target/"))
	return new Map(files.map((f) => [f, clean(readFileSync(join(AZTEC, f), "utf8"))]))
}

/** `path:fn` for each call of `name` outside a `#[test]` function, `fn` being the function the call is in. */
function callers(all: Map<string, string>, ...names: string[]): string[] {
	const call = new RegExp(`(?<!\\bfn )\\b(${names.join("|")}) ?\\(`, "g")
	const found = [...all].flatMap(([path, code]) =>
		[...code.matchAll(call)].flatMap((m) => {
			const before = code.slice(0, m.index)
			const fn = [...before.matchAll(/\bfn (\w+)/g)].at(-1)
			const head = before.slice(0, fn?.index).split(/[;}]/).at(-1) ?? ""
			return /#\[test\b/.test(head) ? [] : [`${path}:${fn?.[1]}`]
		}),
	)
	return [...new Set(found)].sort()
}

/** How many top-level statements of `fn`'s body in `code` call `name`, bare or bound by a `let`. */
function statements(code: string, fn: string, name: string): number {
	expect(code.match(new RegExp(`\\bfn ${fn} ?\\(`, "g"))).toHaveLength(1)
	const body = topLevel(part(code, fn, "{") ?? "")
	return body.match(new RegExp(`(^|;) *(let \\w+ = )?${name} ?\\(`, "g"))?.length ?? 0
}

describe("expiry", () => {
	const all = sources()
	const labelCheck = all.get(LABEL_CHECK) ?? ""
	const token = all.get(TOKEN) ?? ""

	test("is set only by expire_at_anchor, to the anchor plus SPEND_WINDOW", () => {
		expect(callers(all, "set_expiration_timestamp")).toEqual([`${LABEL_CHECK}:expire_at_anchor`])
		expect(part(labelCheck, "expire_at_anchor", "{")?.trim()).toBe(
			"let anchor = context.get_anchor_block_header().timestamp(); context.set_expiration_timestamp(anchor + SPEND_WINDOW); anchor",
		)
		const everything = [...all.values()].join(" ")
		expect(everything.match(/\bfn expire_at_anchor\b/g)).toHaveLength(1)
		expect(everything.match(/\b(let( mut)?|as) expire_at_anchor\b/g)).toBeNull()
	})

	test("is set by every function that reads the registry at the anchor, except pay_request", () => {
		expect(callers(all, "get_anchor_block_header", "public_storage_historical_read", "historical_public_storage_read")).toEqual([
			`${LABEL_CHECK}:birth_intake_at_anchor`,
			`${LABEL_CHECK}:expire_at_anchor`,
			`${LABEL_CHECK}:record_at_anchor`,
		])
		expect(callers(all, "record_at_anchor")).toEqual([`${LABEL_CHECK}:fresh_root`])
		expect(callers(all, "fresh_root")).toEqual([`${LABEL_CHECK}:check_label`])
		expect(statements(labelCheck, "check_label", "fresh_root")).toBe(1)
		expect(statements(labelCheck, "fresh_root", "expire_at_anchor")).toBe(1)
		// `finish_pay_request` reverts unless the intake read here equals the registry's when it runs.
		expect(callers(all, "birth_intake_at_anchor")).toEqual([`${TOKEN}:open_request`, `${TOKEN}:pay_request`, `${TOKEN}:shield`])
		expect(["shield", "open_request"].map((fn) => statements(token, fn, "expire_at_anchor"))).toEqual([1, 1])
		expect(part(token, "pay_request", "{")).not.toMatch(/\bexpire_at_anchor\b/)
	})
})
