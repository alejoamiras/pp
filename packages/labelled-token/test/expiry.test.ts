import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { callers, literal, part, sources, statements, topLevel } from "./noir-source"

// A transaction that reads the registry at its anchor must land within a window of it, or an old proof
// keeps announcing to a rotated intake or spending against a retired root: `SPEND_WINDOW` for a checked
// spend, `INTAKE_WINDOW` for a shield. A request opening announces nothing and keeps the wallet's default
// expiry: a code sealed to a rotated intake fails at payment, where `finish_pay_request` checks the intake.
// One helper sets that expiry; each function that reads at the anchor is named here with how it meets the rule.
// A screened S1 binds its transaction too: a later spend of its outputs requires it to have landed within
// `SPEND_WINDOW` of the S1's own anchor, so `publish_validity` expires it then, from the header it proved.

const AZTEC = join(import.meta.dirname, "../../../contracts/bridge/aztec")
const LABEL_CHECK = "asp_registry/src/label_check.nr"
const TOKEN = "labelled_token/src/main.nr"
const VALIDITY = "labelled_token/src/validity.nr"
const DISCOVERY = "labelled_token/src/discovery.nr"

describe("expiry", () => {
	const all = sources(AZTEC)
	const labelCheck = all.get(LABEL_CHECK) ?? ""
	const token = all.get(TOKEN) ?? ""

	test("is set only by expire_at_anchor, to the anchor plus the window its caller names, and publish_validity", () => {
		expect(callers(all, "set_expiration_timestamp")).toEqual([`${LABEL_CHECK}:expire_at_anchor`, `${VALIDITY}:publish_validity`])
		// The header proved against the S1's anchor, then the screened bound from that header's time: these statements
		// exactly, once and none nested, so no branch or closure skips the bound and no other header's time sets it.
		const publish = part(all.get(VALIDITY) ?? "", "publish_validity", "{") ?? ""
		const bound = [
			"let anchor_header = context.get_block_header_at(anchor.unwrap());",
			`assert( anchor_header.hash() == payload.get(VALIDITY_ANCHOR_INDEX), ${literal("S1 anchor not in this transaction's archive")}, );`,
			"if payload.get(VALIDITY_KIND_INDEX) == VALIDITY_KIND_SCREENED { context.set_expiration_timestamp(anchor_header.timestamp() + SPEND_WINDOW); }",
		].join(" ")
		expect(publish.split(bound)).toHaveLength(2)
		const at = publish.indexOf(bound)
		expect(topLevel(publish).slice(at, at + bound.length)).toBe(topLevel(bound))
		expect(part(labelCheck, "expire_at_anchor", "{")?.trim()).toBe(
			"let anchor = context.get_anchor_block_header().timestamp(); context.set_expiration_timestamp(anchor + window); anchor",
		)
		const everything = [...all.values()].join(" ")
		expect(everything.match(/\bfn expire_at_anchor\b/g)).toHaveLength(1)
		expect(everything.match(/\b(let( mut)?|as) expire_at_anchor\b/g)).toBeNull()
		expect(callers(all, "expire_at_anchor")).toEqual([`${LABEL_CHECK}:live_roots`, `${TOKEN}:shield`])
		expect(part(labelCheck, "live_roots", "{")).toContain("expire_at_anchor(context, SPEND_WINDOW)")
		expect(part(token, "shield", "{")).toContain("expire_at_anchor(self.context, INTAKE_WINDOW)")
	})

	// The screened entry points, each with the debit that proves its labels: every one reaches `live_roots` and its
	// `SPEND_WINDOW` through the debit, which no branch skips. A screened path that stops reading the registry at its
	// anchor must set the expiry itself, and this list fails until it says how.
	test("is SPEND_WINDOW on every screened entry point, through its debit's label check", () => {
		expect(labelCheck.match(/\bglobal SPEND_WINDOW\b[^;]*;/g)).toEqual(["global SPEND_WINDOW: u64 = 600;"])
		const single = ["burn_checked_for_exit", "pay_label", "transfer_private", "unshield"]
		const pair = ["burn_checked_pair", "transfer_private_pair", "unshield_pair"]
		expect(callers(all, "_checked_debit")).toEqual(single.map((f) => `${TOKEN}:${f}`))
		expect(callers(all, "_checked_debit_pair")).toEqual(pair.map((f) => `${TOKEN}:${f}`))
		for (const f of single) expect(statements(token, f, "self\\.internal\\._checked_debit"), f).toBe(1)
		for (const f of pair) expect(statements(token, f, "self\\.internal\\._checked_debit_pair"), f).toBe(1)
		// The probe crate is the registry's test harness, deployed by no generation.
		const deployed = (name: string) => callers(all, name).filter((c) => !c.startsWith("asp_registry_probe/"))
		expect(deployed("check_label")).toEqual([`${LABEL_CHECK}:check_labels`, `${TOKEN}:_checked_debit`])
		expect(deployed("check_labels")).toEqual([`${TOKEN}:_checked_debit_pair`])
		expect(statements(token, "_checked_debit", "check_label")).toBe(1)
		expect(statements(token, "_checked_debit_pair", "check_labels")).toBe(1)
		// Generic, so `statements` cannot find it by name: its first statement is the one check.
		expect(labelCheck).toMatch(/\bfn check_labels<[^{]*\{ let root = check_label\(context, registry, labels\[0\], paths\[0\]\);/)
	})

	test("is set by every function that reads the registry at the anchor, except the request pair", () => {
		// Discovery reads its minter's link at the header a sync reads, unconstrained and in no transaction: no expiry binds it.
		expect(callers(all, "get_anchor_block_header", "public_storage_historical_read", "historical_public_storage_read")).toEqual([
			`${LABEL_CHECK}:birth_intake_at_anchor`,
			`${LABEL_CHECK}:expire_at_anchor`,
			`${LABEL_CHECK}:record_at_anchor`,
			`${DISCOVERY}:immutable_at`,
		])
		expect(all.get(DISCOVERY)).toMatch(/\bpub\(crate\) unconstrained fn immutable_at\b/)
		expect(callers(all, "record_at_anchor")).toEqual([`${LABEL_CHECK}:live_roots`])
		expect(callers(all, "live_roots")).toEqual([`${LABEL_CHECK}:check_label`])
		expect(statements(labelCheck, "check_label", "live_roots")).toBe(1)
		expect(statements(labelCheck, "live_roots", "expire_at_anchor")).toBe(1)
		// `finish_pay_request` reverts unless the intake read here equals the registry's when it runs.
		expect(callers(all, "birth_intake_at_anchor")).toEqual([`${TOKEN}:open_request`, `${TOKEN}:pay_request`, `${TOKEN}:shield`])
		expect(statements(token, "shield", "expire_at_anchor")).toBe(1)
		for (const fn of ["open_request", "pay_request"]) expect(part(token, fn, "{"), fn).not.toMatch(/\bexpire_at_anchor\b/)
	})
})
