import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { callers, part, sources, statements } from "./noir-source"

// A transaction that reads the registry at its anchor must land within a window of it, or an old proof
// keeps announcing to a rotated intake or spending against a retired root: `SPEND_WINDOW` for a checked
// spend, `INTAKE_WINDOW` for a shield or request opening. One helper sets that expiry; each function that
// reads at the anchor is named here with how it meets the rule.

const AZTEC = join(import.meta.dirname, "../../../contracts/bridge/aztec")
const LABEL_CHECK = "asp_registry/src/label_check.nr"
const TOKEN = "labelled_token/src/main.nr"

describe("expiry", () => {
	const all = sources(AZTEC)
	const labelCheck = all.get(LABEL_CHECK) ?? ""
	const token = all.get(TOKEN) ?? ""

	test("is set only by expire_at_anchor, to the anchor plus the window its caller names", () => {
		expect(callers(all, "set_expiration_timestamp")).toEqual([`${LABEL_CHECK}:expire_at_anchor`])
		expect(part(labelCheck, "expire_at_anchor", "{")?.trim()).toBe(
			"let anchor = context.get_anchor_block_header().timestamp(); context.set_expiration_timestamp(anchor + window); anchor",
		)
		const everything = [...all.values()].join(" ")
		expect(everything.match(/\bfn expire_at_anchor\b/g)).toHaveLength(1)
		expect(everything.match(/\b(let( mut)?|as) expire_at_anchor\b/g)).toBeNull()
		expect(callers(all, "expire_at_anchor")).toEqual([`${LABEL_CHECK}:live_roots`, `${TOKEN}:open_request`, `${TOKEN}:shield`])
		expect(part(labelCheck, "live_roots", "{")).toContain("expire_at_anchor(context, SPEND_WINDOW)")
		for (const fn of ["shield", "open_request"])
			expect(part(token, fn, "{"), fn).toContain("expire_at_anchor(self.context, INTAKE_WINDOW)")
	})

	test("is set by every function that reads the registry at the anchor, except pay_request", () => {
		expect(callers(all, "get_anchor_block_header", "public_storage_historical_read", "historical_public_storage_read")).toEqual([
			`${LABEL_CHECK}:birth_intake_at_anchor`,
			`${LABEL_CHECK}:expire_at_anchor`,
			`${LABEL_CHECK}:record_at_anchor`,
		])
		expect(callers(all, "record_at_anchor")).toEqual([`${LABEL_CHECK}:live_roots`])
		expect(callers(all, "live_roots")).toEqual([`${LABEL_CHECK}:check_label`])
		expect(statements(labelCheck, "check_label", "live_roots")).toBe(1)
		expect(statements(labelCheck, "live_roots", "expire_at_anchor")).toBe(1)
		// `finish_pay_request` reverts unless the intake read here equals the registry's when it runs.
		expect(callers(all, "birth_intake_at_anchor")).toEqual([`${TOKEN}:open_request`, `${TOKEN}:pay_request`, `${TOKEN}:shield`])
		expect(["shield", "open_request"].map((fn) => statements(token, fn, "expire_at_anchor"))).toEqual([1, 1])
		expect(part(token, "pay_request", "{")).not.toMatch(/\bexpire_at_anchor\b/)
	})
})
