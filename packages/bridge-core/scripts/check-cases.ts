#!/usr/bin/env bun
/**
 * `bun scripts/check-cases.ts <group> <vitest-json-report>…`: fails unless every case id of the
 * group passed in the reports, and no test in them was skipped or left as a to-do. A case is a test
 * whose name starts with its id and a space; a skipped, todo or filtered case is a gate that never
 * ran, so it fails like a broken one. A test may skip only as a case of the group `SKIPS_RUN_IN`
 * names, whose own job requires it by name.
 */
import { readFileSync } from "node:fs"

/** The named cases each gate must run; a list only grows as its phases land. */
export const CASE_GROUPS = {
	deploy: ["D0", "D1a", "D1b"],
	/**
	 * Every case the bridge shards run, and the three that run at the unit layer (S6u, S7u, E1u). The experimental
	 * stack's own cases skip in the shards, which carry no signer, and are `stack-x`'s.
	 */
	bridge: [
		"D0",
		"D1a",
		"D1b",
		"B1",
		"B2",
		"B3",
		"S1",
		"S2",
		"S2b",
		"S3",
		"S4",
		"S5",
		"S6u",
		"S7",
		"S7u",
		"J1",
		"J2",
		"J3",
		"P1",
		"E1",
		"E1u",
		"E2",
		"E3",
		"E4",
		"X1",
		"X2",
		"BT1",
		"M1",
		"M2",
		"M3",
		"M4",
		"TP3",
		"TP4",
		"TP5",
		"TP6",
		"OL1",
		"OL2",
	],
	/**
	 * The experimental stack: the policy cases on its own signer's HTTP front, a page's claims (AP1), its registry
	 * without the dev key (AP2), an unshield whose public exit and change no S1 covers (TR6), and a client's own settle
	 * through the policy co-signer (TP8). TP1 lands claims, a screened transfer and a screened pair exit; TP7 refuses a
	 * screened transaction sent past its expiry.
	 */
	"stack-x": ["TP1 claims:", "TP1 transfer:", "TP1 pair:", "TP2", "TP3", "TP4", "TP5", "TP6", "TP7", "AP1", "AP2", "TR6", "TP8"],
	"local-stack": ["L1"],
} as const satisfies Record<string, readonly string[]>

export type CaseGroup = keyof typeof CASE_GROUPS

/** The group whose job runs the cases a group's reports may show skipped: the shards skip the experimental stack's. */
export const SKIPS_RUN_IN: Partial<Record<CaseGroup, CaseGroup>> = { bridge: "stack-x" }

type Assertion = { title: string; status: string }
type Report = { testResults: { assertionResults: Assertion[] }[] }

/** Each required id that did not pass exactly as named, with the reason. */
export function missingCases(required: readonly string[], reports: readonly Report[]): string[] {
	const results = reports.flatMap((r) => r.testResults.flatMap((t) => t.assertionResults))
	return required.flatMap((id) => {
		const named = results.filter((a) => a.title.startsWith(`${id} `))
		if (named.length === 0) return [`${id}: not run`]
		const bad = named.filter((a) => a.status !== "passed")
		return bad.length ? [`${id}: ${bad.map((a) => a.status).join(", ")}`] : []
	})
}

/** Each test in the reports that did not pass and is not a case of `elsewhere` skipped here, with its status. */
export function unrunTests(reports: readonly Report[], elsewhere: readonly string[] = []): string[] {
	const runsElsewhere = (title: string) => elsewhere.some((id) => title.startsWith(`${id} `))
	return reports
		.flatMap((r) => r.testResults.flatMap((t) => t.assertionResults))
		.filter((a) => a.status !== "passed" && !(a.status === "skipped" && runsElsewhere(a.title)))
		.map((a) => `${a.title.slice(0, 60)}: ${a.status}`)
}

if (import.meta.main) {
	const [group, ...paths] = process.argv.slice(2)
	if (!group || !(group in CASE_GROUPS) || paths.length === 0) {
		console.error(`usage: bun scripts/check-cases.ts <${Object.keys(CASE_GROUPS).join("|")}> <report.json>…`)
		process.exit(2)
	}
	const reports = paths.map((p) => JSON.parse(readFileSync(p, "utf8")) as Report)
	const elsewhere = SKIPS_RUN_IN[group as CaseGroup]
	const missing = [
		...missingCases(CASE_GROUPS[group as CaseGroup], reports),
		...unrunTests(reports, elsewhere === undefined ? [] : CASE_GROUPS[elsewhere]),
	]
	if (missing.length) {
		console.error(`[check-cases] ${group}: ${missing.join("; ")}`)
		process.exit(1)
	}
	console.log(`[check-cases] ${group}: ${CASE_GROUPS[group as CaseGroup].join(", ")} passed`)
}
