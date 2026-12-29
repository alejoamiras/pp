#!/usr/bin/env bun
/**
 * `bun scripts/check-cases.ts <group> <vitest-json-report>…`: fails unless every case id of the
 * group passed in the reports, and no test in them was skipped or left as a to-do. A case is a test
 * whose name starts with its id and a space; a skipped, todo or filtered case is a gate that never
 * ran, so it fails like a broken one. A test may skip only where `SKIPS_RUN_IN` allows it.
 */
import { readFileSync } from "node:fs"

/** The named cases each gate must run; a list only grows as its phases land. */
export const CASE_GROUPS = {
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
	/** The experimental stack's widest screened send, eight labels holding 43 notes, in a job of its own for its setup. */
	"stack-x-labels": ["TP1 labels:"],
} as const satisfies Record<string, readonly string[]>

export type CaseGroup = keyof typeof CASE_GROUPS

/** A file whose job runs it whole and fails on any skip, and the group that job checks. */
export type RunElsewhere = { group: CaseGroup; file: string }

/**
 * Where a group's reports may show a test skipped: in one of these files, as a case of its group. The shards skip the
 * experimental stack's cases, which need its signer.
 */
export const SKIPS_RUN_IN: Partial<Record<CaseGroup, readonly RunElsewhere[]>> = {
	bridge: [
		{ group: "stack-x", file: "test/integration/stack/policy.stack.test.ts" },
		{ group: "stack-x-labels", file: "test/integration/stack/policy-labels.stack.test.ts" },
	],
}

type Assertion = { title: string; status: string }
type Report = { success?: boolean; testResults: { name?: string; status?: string; assertionResults: Assertion[] }[] }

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

/**
 * Each report that failed, file that did not pass (one that failed to load has no tests to read), and test that did
 * not pass and is not a skip `elsewhere` allows, with its status.
 */
export function unrunTests(reports: readonly Report[], elsewhere: readonly RunElsewhere[] = []): string[] {
	const allowed = (file: string | undefined, a: Assertion) =>
		a.status === "skipped" &&
		elsewhere.some((e) => (file ?? "").endsWith(`/${e.file}`) && CASE_GROUPS[e.group].some((id) => a.title.startsWith(`${id} `)))
	return reports.flatMap((r, i) => [
		...(r.success === false ? [`report ${i + 1}: success false`] : []),
		...r.testResults.flatMap((t) => [
			...(t.status !== undefined && t.status !== "passed" ? [`${t.name ?? "a file"}: ${t.status}`] : []),
			...t.assertionResults
				.filter((a) => a.status !== "passed" && !allowed(t.name, a))
				.map((a) => `${a.title.slice(0, 60)}: ${a.status}`),
		]),
	])
}

if (import.meta.main) {
	const [group, ...paths] = process.argv.slice(2)
	if (!group || !(group in CASE_GROUPS) || paths.length === 0) {
		console.error(`usage: bun scripts/check-cases.ts <${Object.keys(CASE_GROUPS).join("|")}> <report.json>…`)
		process.exit(2)
	}
	const reports = paths.map((p) => JSON.parse(readFileSync(p, "utf8")) as Report)
	const missing = [...missingCases(CASE_GROUPS[group as CaseGroup], reports), ...unrunTests(reports, SKIPS_RUN_IN[group as CaseGroup])]
	if (missing.length) {
		console.error(`[check-cases] ${group}: ${missing.join("; ")}`)
		process.exit(1)
	}
	console.log(`[check-cases] ${group}: ${CASE_GROUPS[group as CaseGroup].join(", ")} passed`)
}
